//! AI 可以呼叫的 cng6 功能(Gemini function calling)。
//!
//! 只在放 API key 的那台執行, 用的是那台的郵件、待辦(整個 cluster 共用)、發票、天氣與 cluster 狀態。
//! 讀信用 BODY.PEEK, 不會把信標成已讀。

use chrono::TimeZone;
use serde_json::{Value, json};

use crate::plugins::mail::imap::{Job, Out};
use crate::plugins::{books, calendar, cluster, invoice, mail, music, notes, photos, todo, weather};

/// 工具需要的其他 plugin
#[derive(Clone)]
pub struct Deps {
    pub mail: mail::Shared,
    pub todo: todo::Shared,
    pub calendar: calendar::Shared,
    pub invoice: invoice::Shared,
    pub weather: weather::Shared,
    pub cluster: cluster::Shared,
    pub music: music::Shared,
    pub notes: notes::Shared,
    pub books: books::Shared,
    pub photos: photos::Shared,
    /// 文件歸檔(用到 AI, 比 AI 晚建立, 建好後用 `ai::Shared::set_docs` 放進來)
    pub docs: std::sync::Arc<std::sync::OnceLock<crate::plugins::docs::Shared>>,
    /// 物品與保固(同上, 建好後用 `ai::Shared::set_items` 放進來)
    pub items: std::sync::Arc<std::sync::OnceLock<crate::plugins::items::Shared>>,
}

/// 給 Gemini 的工具說明
pub fn declarations() -> Value {
    json!([{ "functionDeclarations": [
        {
            "name": "search_mail",
            "description": "搜尋使用者的 Gmail(Gmail 搜尋語法, 例如 'from:amazon newer_than:7d'、'is:unread in:inbox'、'發票')。回傳信件清單(新的在前)。",
            "parameters": { "type": "object", "properties": {
                "query": { "type": "string", "description": "Gmail 搜尋條件; 空字串表示所有郵件" },
                "account": { "type": "string", "description": "帳號名稱(選填, 不填就搜尋全部帳號)" },
                "max": { "type": "integer", "description": "最多幾封, 預設 10, 最多 30" }
            }, "required": ["query"] }
        },
        {
            "name": "read_mail",
            "description": "讀一封信的內容(主旨、寄件者、日期、內文、附件名稱)。account 與 id 從 search_mail 的結果取得。",
            "parameters": { "type": "object", "properties": {
                "account": { "type": "string" },
                "id": { "type": "string" }
            }, "required": ["account", "id"] }
        },
        {
            "name": "mail_action",
            "description": "對郵件做動作: trash(移到垃圾桶, 30 天內可以從垃圾桶救回)、archive(封存, 移出收件匣)、inbox(移回收件匣)、read / unread(標成已讀 / 未讀)、star / unstar(加星號 / 取消)。可以指定 ids(search_mail 結果裡的 id), 或給 query(Gmail 搜尋語法, 對全部符合的信做, 一次最多 500 封)。trash、archive 前一定要先用 search_mail 查出來, 告訴使用者總共幾封、列出幾封例子, 使用者同意後才呼叫。",
            "parameters": { "type": "object", "properties": {
                "account": { "type": "string", "description": "帳號名稱" },
                "action": { "type": "string", "description": "trash、archive、inbox、read、unread、star 或 unstar" },
                "ids": { "type": "array", "items": { "type": "string" }, "description": "信件 id(和 query 二選一)" },
                "query": { "type": "string", "description": "Gmail 搜尋條件, 例如 'subject:\"Mobile01 EDM\"'(和 ids 二選一)" }
            }, "required": ["account", "action"] }
        },
        {
            "name": "list_todos",
            "description": "列出待辦(整個 cluster 共用)。每一項可以有好幾個標籤(例如「個人」「公司」「攝影」), 回傳也包含有哪些標籤。",
            "parameters": { "type": "object", "properties": {
                "include_done": { "type": "boolean", "description": "是否包含已完成的, 預設 false" },
                "tag": { "type": "string", "description": "只列有這個標籤的(標籤名稱, 例如 公司; 選填)" }
            } }
        },
        {
            "name": "add_todo",
            "description": "新增一項待辦。",
            "parameters": { "type": "object", "properties": {
                "title": { "type": "string" },
                "priority": { "type": "integer", "description": "1 高, 2 中(預設), 3 低" },
                "due": { "type": "string", "description": "到期日 YYYY-MM-DD, 有時間用 YYYY-MM-DD HH:MM(選填; 到時推播提醒, 只有日期是當天早上 9 點)" },
                "notes": { "type": "string", "description": "備註(選填)" },
                "repeat": { "type": "string", "description": "重複(選填): 每天、平日、每週一(可以好幾天, 例如 每週一三五)、每月5號、每月底、每年3/5。重複的待辦完成時會移到下一次" },
                "tags": { "type": "array", "items": { "type": "string" }, "description": "標籤名稱(可以好幾個, 例如 [\"個人\", \"攝影\"]; 選填, 沒給是「個人」)。工作相關的用「公司」; 盡量用已經有的標籤, 沒有的名稱會新增標籤" }
            }, "required": ["title"] }
        },
        {
            "name": "update_todo",
            "description": "修改待辦: 標成完成/未完成、改內容、優先順序、到期日(空字串清掉)、備註、重複(空字串取消)、換標籤(tags, 給完整的新標籤; 空陣列拿掉全部)。重複的待辦標成完成時是移到下一次的到期日。id 從 list_todos 取得。",
            "parameters": { "type": "object", "properties": {
                "id": { "type": "string" },
                "done": { "type": "boolean" },
                "title": { "type": "string" },
                "priority": { "type": "integer" },
                "due": { "type": "string" },
                "notes": { "type": "string" },
                "repeat": { "type": "string" },
                "tags": { "type": "array", "items": { "type": "string" }, "description": "換成這些標籤(標籤名稱)" }
            }, "required": ["id"] }
        },
        {
            "name": "list_events",
            "description": "查行事曆: 一段日期之間的行程(自己的行程、訂閱的行事曆、國定假日)與有到期日的待辦。",
            "parameters": { "type": "object", "properties": {
                "from": { "type": "string", "description": "開始日期 YYYY-MM-DD(預設今天)" },
                "to": { "type": "string", "description": "結束日期 YYYY-MM-DD(含; 預設開始後 7 天)" }
            } }
        },
        {
            "name": "add_event",
            "description": "在行事曆新增行程(整個 cluster 共用)。整天的 start 用 YYYY-MM-DD, 有時間的用 YYYY-MM-DD HH:MM; end 寫法要和 start 一樣。",
            "parameters": { "type": "object", "properties": {
                "title": { "type": "string" },
                "start": { "type": "string" },
                "end": { "type": "string", "description": "結束(選填); 整天的是最後一天" },
                "location": { "type": "string" },
                "notes": { "type": "string" },
                "remind": { "type": "integer", "description": "開始前幾分鐘推播提醒(選填, 0 是準時; 整天的從當天早上 9 點算)" },
                "repeat": { "type": "string", "description": "重複(選填): 每天、平日、每週一、每月5號、每年3/5" }
            }, "required": ["title", "start"] }
        },
        {
            "name": "delete_event",
            "description": "刪除自己的行程(id 從 list_events 取得, 只有 source 是 local 的可以刪)。刪除前要先和使用者確認。",
            "parameters": { "type": "object", "properties": {
                "id": { "type": "string" }
            }, "required": ["id"] }
        },
        {
            "name": "search_photos",
            "description": "用文字找使用者相簿裡的照片(AI 事先看過每張照片寫的描述與關鍵字, 加上拍攝地點與檔名; 繁簡不分)。例如「海邊」「生日蛋糕 蠟燭」「貓」。可以限定拍攝日期。回答時把結果的 md 原樣放進回答(會顯示成縮圖, 點了可以開照片), 再簡短說明。",
            "parameters": { "type": "object", "properties": {
                "query": { "type": "string", "description": "關鍵字, 空白分開的每個詞都要符合; 空字串表示只用日期找" },
                "from": { "type": "string", "description": "拍攝日期起 YYYY-MM-DD(選填)" },
                "to": { "type": "string", "description": "拍攝日期到 YYYY-MM-DD(選填, 含)" },
                "max": { "type": "integer", "description": "最多幾張(預設 12, 最多 40)" }
            } }
        },
        {
            "name": "photo_index_status",
            "description": "相簿有多少張照片已經有 AI 描述(search_photos 只找得到有描述的), 與描述工作的進度。"
        },
        {
            "name": "start_photo_index",
            "description": "開始在背景讓 AI 看還沒描述的照片並寫描述(會把照片縮圖送給 Gemini)。之後新照片也會自動描述。"
        },
        {
            "name": "list_scheduled_tasks",
            "description": "列出 AI 定時任務(每天固定時間讓 AI 執行的指示)。"
        },
        {
            "name": "add_scheduled_task",
            "description": "新增 AI 定時任務: 每天(或每週幾)固定時間讓 AI 執行一段指示, 結果放在一個對話裡並推播給使用者。例如「每天早上 8 點整理今天的待辦、行程、天氣和未讀郵件」。新增前先跟使用者確認名稱、時間與內容。",
            "parameters": { "type": "object", "properties": {
                "name": { "type": "string", "description": "簡短的名稱, 例如「早安摘要」" },
                "prompt": { "type": "string", "description": "到時候要 AI 做的事(寫清楚要查哪些資料、怎麼整理)" },
                "time": { "type": "string", "description": "HH:MM, 24 小時制" },
                "days": { "type": "string", "description": "每天、平日、週末, 或星期幾例如「一三五」(預設每天)" }
            }, "required": ["name", "prompt", "time"] }
        },
        {
            "name": "delete_scheduled_task",
            "description": "刪除 AI 定時任務(id 從 list_scheduled_tasks 取得)。刪除前先跟使用者確認。",
            "parameters": { "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"] }
        },
        {
            "name": "invoice_status",
            "description": "電子發票的對獎狀況: 中獎的發票(獎項、金額、領獎期限、是否已領)、未開獎的數量、找不到號碼的信。"
        },
        {
            "name": "search_notes",
            "description": "搜尋使用者的筆記(notebook 資料夾的 .md/.txt; 檔名與內容, 繁簡不分)。query 空字串時列出所有筆記(最近修改的在前)。",
            "parameters": { "type": "object", "properties": {
                "query": { "type": "string" }
            }, "required": ["query"] }
        },
        {
            "name": "read_note",
            "description": "讀一個筆記的全文。path 從 search_notes 取得。",
            "parameters": { "type": "object", "properties": {
                "path": { "type": "string" }
            }, "required": ["path"] }
        },
        {
            "name": "save_note",
            "description": "新增筆記, 或整個取代既有筆記的內容。取代既有筆記前一定要先讓使用者確認; 新增可以直接做。name 只給名稱時存成 .md。",
            "parameters": { "type": "object", "properties": {
                "path": { "type": "string", "description": "要取代的既有筆記路徑(新增時不填)" },
                "name": { "type": "string", "description": "新筆記的名稱(新增時用)" },
                "text": { "type": "string", "description": "內容(Markdown)" }
            }, "required": ["text"] }
        },
        {
            "name": "list_books",
            "description": "列出書庫的書: 書名、作者、格式、讀到幾 %、最後閱讀時間(最近讀的在前)。可以用關鍵字篩選。",
            "parameters": { "type": "object", "properties": {
                "query": { "type": "string" }
            } }
        },
        {
            "name": "cluster_status",
            "description": "cng6 cluster 裡每台機器的狀態: 是否在線、CPU、記憶體、磁碟、溫度、開機時間、版本。"
        },
        {
            "name": "list_music",
            "description": "列出音樂庫的歌曲: 檔名(file, 唯一識別)、歌名、歌手、專輯、長度、播放次數、最後播放時間。可以用關鍵字篩選(繁簡不分, 空白分開的每個詞都要出現)。",
            "parameters": { "type": "object", "properties": {
                "query": { "type": "string", "description": "關鍵字(選填), 比對歌名、歌手、檔名" },
                "sort": { "type": "string", "description": "name(預設, 依檔名)、plays(最常聽)、recent(最近播放)" },
                "max": { "type": "integer", "description": "最多幾首, 預設 200" }
            } }
        },
        {
            "name": "rename_music",
            "description": "歌曲改檔名(副檔名不變, 可省略; 封面、歌詞檔一起改名, 播放清單跟著更新)。呼叫前一定要先把「舊檔名 → 新檔名」給使用者看, 得到同意才改。使用者要一個一個確認時, 每次只提一首, 等回覆再改, 再提下一首。",
            "parameters": { "type": "object", "properties": {
                "file": { "type": "string", "description": "目前的檔名(list_music 的 file)" },
                "new_name": { "type": "string", "description": "新的檔名" }
            }, "required": ["file", "new_name"] }
        },
        {
            "name": "set_music_tag",
            "description": "修改歌曲檔案裡的標籤: title(歌名)、artist(歌手)、album(專輯), value 空字串表示清除。和 rename_music 一樣, 改之前要先讓使用者確認。",
            "parameters": { "type": "object", "properties": {
                "file": { "type": "string" },
                "field": { "type": "string", "description": "title、artist 或 album" },
                "value": { "type": "string" }
            }, "required": ["file", "field", "value"] }
        },
        {
            "name": "search_docs",
            "description": "搜尋文件歸檔(帳單、合約、收據、保單、說明書等, 已經讀出文字, 全文搜尋, 繁簡不分)。回傳文件清單: id、標題、日期、來源、類別、標籤、摘要、符合的片段。query 空字串時列出最新的文件。",
            "parameters": { "type": "object", "properties": {
                "query": { "type": "string", "description": "關鍵字, 空白分開的每個詞都要出現" },
                "max": { "type": "integer", "description": "最多幾份, 預設 20, 最多 50" }
            }, "required": ["query"] }
        },
        {
            "name": "read_doc",
            "description": "讀文件歸檔裡一份文件的資料與讀出來的全文(id 從 search_docs 取得)。",
            "parameters": { "type": "object", "properties": {
                "id": { "type": "string" }
            }, "required": ["id"] }
        },
        {
            "name": "import_mail_attachments",
            "description": "把郵件的附件(PDF、Office、圖片等; 會略過簽名檔、Logo 等小圖片)存進文件歸檔。在背景執行, 呼叫後馬上回來; 已經存過的附件不會重複存, 看過的信下次不會再讀, 所以可以重複呼叫。action: start(開始, 要給 query)、status(看進度)、stop(停止)。匯入的文件會自動讀出文字, 使用者可以在文件歸檔按「AI 整理全部」整理標題與分類。",
            "parameters": { "type": "object", "properties": {
                "action": { "type": "string", "description": "start、status 或 stop" },
                "query": { "type": "string", "description": "Gmail 搜尋條件, 一定要包含 has:attachment, 例如 'has:attachment'、'has:attachment from:taipower'、'has:attachment newer_than:1y'" },
                "account": { "type": "string", "description": "帳號名稱(選填, 不填就是全部帳號)" }
            }, "required": ["action"] }
        },
        {
            "name": "import_mail_photos",
            "description": "把郵件裡的照片和影片存進相簿(放在相簿的「郵件/年-月」資料夾)。會略過簽名檔、Logo、電子報圖片、截圖等不是照片的圖。在背景執行, 呼叫後馬上回來; 相簿已經有的照片不會重複存, 看過的信下次不會再讀, 所以可以重複呼叫。action: start(開始)、status(看進度)、stop(停止)。",
            "parameters": { "type": "object", "properties": {
                "action": { "type": "string", "description": "start、status 或 stop" },
                "query": { "type": "string", "description": "Gmail 搜尋條件(選填)。不填就找所有含照片或影片附件的信(不含促銷、社群通知); 要限定範圍可以給例如 'has:attachment from:mom'、'has:attachment newer_than:1y filename:jpg'" },
                "account": { "type": "string", "description": "帳號名稱(選填, 不填就是全部帳號)" }
            }, "required": ["action"] }
        },
        {
            "name": "search_items",
            "description": "搜尋物品與保固清單(家裡的東西: 放在哪、品牌型號序號、購買日期價格、保固到期日; 也找連結收據的文字)。query 空字串列出全部(最近改的在前)。warranty 是 none / ok / soon(30 天內到期)/ expired。",
            "parameters": { "type": "object", "properties": {
                "query": { "type": "string" },
                "max": { "type": "integer", "description": "最多幾件, 預設 30, 最多 100" }
            }, "required": ["query"] }
        },
        {
            "name": "save_item",
            "description": "新增或修改物品與保固清單裡的一件物品。給 id 是修改(只改有給的欄位), 不給 id 是新增(要給 name)。日期格式 YYYY-MM-DD; location 用 / 分層(例如 客廳/電視櫃)。",
            "parameters": { "type": "object", "properties": {
                "id": { "type": "string" },
                "name": { "type": "string" }, "location": { "type": "string" }, "category": { "type": "string" },
                "tags": { "type": "array", "items": { "type": "string" } }, "quantity": { "type": "integer" },
                "brand": { "type": "string" }, "model": { "type": "string" }, "serial": { "type": "string" },
                "purchase_date": { "type": "string" }, "price": { "type": "number" }, "store": { "type": "string" },
                "warranty_until": { "type": "string" }, "warranty_note": { "type": "string" }, "notes": { "type": "string" },
                "disposed": { "type": "string", "description": "處理掉(賣掉、丟掉)的日期; 空字串表示還在" }
            } }
        },
        {
            "name": "scan_mail_for_items",
            "description": "從郵件找購物紀錄, 把買的耐用品(家電、3C、家具、工具等, 不含食物、日用品、衣服、票券、訂閱)加到物品與保固清單, 收據附件存進文件歸檔並連結。在背景執行(AI 一次讀幾封信), 呼叫後馬上回來; 讀過的信不會再讀, 同一件不會重複加; 加進來的物品有 #郵件匯入 標籤讓使用者檢查。action: start、status、stop。query 選填(Gmail 語法), 不填就用預設的(近三年的訂單、出貨、收據等信)。",
            "parameters": { "type": "object", "properties": {
                "action": { "type": "string", "description": "start、status 或 stop" },
                "query": { "type": "string" },
                "account": { "type": "string", "description": "帳號名稱(選填, 不填就是全部帳號)" }
            }, "required": ["action"] }
        },
        {
            "name": "weather",
            "description": "使用者設定的城市的天氣: 目前天氣與未來幾天的預報、警特報。"
        }
    ]}])
}

/// 工具名稱的中文說明(網頁顯示「正在…」)
pub fn label(name: &str) -> &'static str {
    match name {
        "search_mail" => "搜尋郵件",
        "read_mail" => "讀信",
        "mail_action" => "整理郵件",
        "list_todos" => "查看待辦",
        "add_todo" => "新增待辦",
        "update_todo" => "修改待辦",
        "list_events" => "查看行事曆",
        "search_photos" => "找照片",
        "photo_index_status" => "查看照片描述",
        "start_photo_index" => "開始描述照片",
        "list_scheduled_tasks" => "查看定時任務",
        "add_scheduled_task" => "新增定時任務",
        "delete_scheduled_task" => "刪除定時任務",
        "add_event" => "新增行程",
        "delete_event" => "刪除行程",
        "invoice_status" => "查看發票",
        "cluster_status" => "查看機器狀態",
        "weather" => "查看天氣",
        "list_music" => "查看音樂",
        "search_notes" => "搜尋筆記",
        "read_note" => "讀筆記",
        "save_note" => "儲存筆記",
        "list_books" => "查看書庫",
        "rename_music" => "歌曲改檔名",
        "set_music_tag" => "修改歌曲資訊",
        "search_docs" => "搜尋文件歸檔",
        "read_doc" => "讀文件",
        "import_mail_attachments" => "匯入郵件附件",
        "import_mail_photos" => "匯入郵件照片",
        "search_items" => "查看物品",
        "save_item" => "儲存物品",
        "scan_mail_for_items" => "從郵件找購物紀錄",
        _ => "使用工具",
    }
}

fn local_time(ts: i64) -> String {
    chrono::Local.timestamp_opt(ts, 0).single().map(|t| t.format("%Y-%m-%d %H:%M").to_string()).unwrap_or_default()
}

fn s<'a>(args: &'a Value, k: &str) -> &'a str {
    args[k].as_str().unwrap_or("").trim()
}

/// 執行一個工具, 回傳結果(錯誤也包成 {"error": …} 讓模型知道)
pub async fn run(deps: &Deps, name: &str, args: &Value) -> Value {
    let r = match name {
        "search_mail" => search_mail(deps, args).await,
        "read_mail" => read_mail(deps, args).await,
        "mail_action" => mail_action(deps, args).await,
        "list_todos" => Ok(list_todos(deps, args)),
        "add_todo" => add_todo(deps, args),
        "update_todo" => update_todo(deps, args),
        "list_events" => list_events(deps, args),
        "search_photos" => search_photos(deps, args),
        "add_event" => add_event(deps, args),
        "delete_event" => deps.calendar.remove(s(args, "id")).map(|e| json!({ "deleted": e.title })),
        "invoice_status" => Ok(invoice_status(deps)),
        "cluster_status" => Ok(cluster_status(deps)),
        "weather" => Ok(weather(deps)),
        "list_music" => Ok(list_music(deps, args)),
        "search_notes" => Ok(search_notes(deps, args)),
        "read_note" => {
            deps.notes.read(s(args, "path")).map(|(text, _)| json!({ "path": s(args, "path"), "text": text }))
        }
        "save_note" => save_note(deps, args),
        "list_books" => Ok(list_books(deps, args)),
        "rename_music" => deps
            .music
            .rename(s(args, "file"), s(args, "new_name"))
            .map(|to| json!({ "renamed": { "from": s(args, "file"), "to": to } })),
        "set_music_tag" => {
            let (file, field, value) = (s(args, "file"), s(args, "field"), s(args, "value"));
            deps.music.set_tag(file, field, value).map(|()| json!({ "updated": { "file": file, field: value } }))
        }
        "search_docs" => search_docs(deps, args),
        "read_doc" => read_doc(deps, args),
        "import_mail_attachments" => import_mail_attachments(deps, args).await,
        "import_mail_photos" => import_mail_photos(deps, args).await,
        "search_items" => search_items(deps, args),
        "save_item" => save_item(deps, args),
        "scan_mail_for_items" => scan_mail_for_items(deps, args).await,
        _ => Err(format!("沒有這個工具: {name}")),
    };
    r.unwrap_or_else(|e| json!({ "error": e }))
}

fn docs(deps: &Deps) -> Result<&crate::plugins::docs::Shared, String> {
    deps.docs.get().ok_or_else(|| "文件歸檔還沒準備好".to_string())
}

fn search_docs(deps: &Deps, args: &Value) -> Result<Value, String> {
    let max = args["max"].as_u64().unwrap_or(20).clamp(1, 50) as usize;
    let all = docs(deps)?.list(s(args, "query"));
    let total = all.len();
    let list: Vec<Value> = all
        .into_iter()
        .take(max)
        .map(|v| {
            let d = v.doc;
            json!({
                "id": d.id, "title": d.title, "date": d.date, "correspondent": d.correspondent,
                "category": d.category, "tags": d.tags, "summary": d.summary, "snippet": v.snippet,
                "file": d.file, "source": d.source,
            })
        })
        .collect();
    Ok(json!({ "total": total, "docs": list }))
}

fn read_doc(deps: &Deps, args: &Value) -> Result<Value, String> {
    let d = docs(deps)?.get(s(args, "id")).ok_or("沒有這份文件")?;
    let mut text = d.text.clone();
    if text.chars().count() > MAX_BODY {
        text = text.chars().take(MAX_BODY).collect::<String>() + "\n…(後面省略)";
    }
    Ok(json!({
        "id": d.id, "title": d.title, "date": d.date, "correspondent": d.correspondent,
        "category": d.category, "tags": d.tags, "summary": d.summary, "note": d.note,
        "file": d.file, "pages": d.pages, "source": d.source, "text": text,
    }))
}

async fn import_mail_attachments(deps: &Deps, args: &Value) -> Result<Value, String> {
    let d = docs(deps)?.clone();
    match s(args, "action") {
        "status" => Ok(json!(d.mail_import())),
        "stop" => {
            d.stop_mail_import();
            Ok(json!({ "stopping": true, "progress": d.mail_import() }))
        }
        "start" => {
            let query = s(args, "query");
            if !query.contains("has:attachment") {
                return Err("query 要包含 has:attachment".into());
            }
            let account = s(args, "account");
            let accounts: Vec<String> = if account.is_empty() { Vec::new() } else { vec![account.to_string()] };
            let q = query.to_string();
            let shared = tokio::task::spawn_blocking(move || d.start_mail_import(&accounts, &q).map(|_| d))
                .await
                .map_err(|e| e.to_string())??;
            // 等搜尋完, 才能回報總共幾封
            let mut st = shared.mail_import();
            for _ in 0..30 {
                if !st.searching {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                st = shared.mail_import();
            }
            Ok(json!({
                "started": true,
                "progress": st,
                "note": "在背景匯入, 進度可以在文件歸檔 App 看到, 或用 action=status 查",
            }))
        }
        other => Err(format!("不認得的 action '{other}'(start、status、stop)")),
    }
}

async fn import_mail_photos(deps: &Deps, args: &Value) -> Result<Value, String> {
    let p = deps.photos.clone();
    match s(args, "action") {
        "status" => Ok(json!(p.mail_import())),
        "stop" => {
            p.stop_mail_import();
            Ok(json!({ "stopping": true, "progress": p.mail_import() }))
        }
        "start" => {
            let account = s(args, "account");
            let accounts: Vec<String> = if account.is_empty() { Vec::new() } else { vec![account.to_string()] };
            let q = s(args, "query").to_string();
            let shared = tokio::task::spawn_blocking(move || p.start_mail_import(&accounts, &q).map(|_| p))
                .await
                .map_err(|e| e.to_string())??;
            // 等搜尋完, 才能回報總共幾封
            let mut st = shared.mail_import();
            for _ in 0..30 {
                if !st.searching {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                st = shared.mail_import();
            }
            Ok(json!({
                "started": true,
                "progress": st,
                "note": "在背景匯入, 照片存在相簿的「郵件」資料夾, 可以用 action=status 查進度",
            }))
        }
        other => Err(format!("不認得的 action '{other}'(start、status、stop)")),
    }
}

fn items(deps: &Deps) -> Result<&crate::plugins::items::Shared, String> {
    deps.items.get().ok_or_else(|| "物品與保固還沒準備好".to_string())
}

fn search_items(deps: &Deps, args: &Value) -> Result<Value, String> {
    let max = args["max"].as_u64().unwrap_or(30).clamp(1, 100) as usize;
    let s_ = items(deps)?;
    let today = crate::plugins::items::today();
    let all = s_.list(s(args, "query"));
    let total = all.len();
    let list: Vec<Value> = all
        .into_iter()
        .take(max)
        .map(|i| {
            let docs: Vec<String> = s_.doc_refs(&i).into_iter().map(|d| d.title).collect();
            json!({
                "id": i.id, "name": i.name, "location": i.location, "category": i.category, "tags": i.tags,
                "quantity": i.quantity, "brand": i.brand, "model": i.model, "serial": i.serial,
                "purchase_date": i.purchase_date, "price": i.price, "store": i.store,
                "warranty_until": i.warranty_until, "warranty": i.warranty(today), "warranty_days": i.warranty_days(today),
                "warranty_note": i.warranty_note, "notes": i.notes, "docs": docs, "disposed": i.disposed,
            })
        })
        .collect();
    Ok(json!({ "total": total, "today": today.to_string(), "items": list }))
}

fn save_item(deps: &Deps, args: &Value) -> Result<Value, String> {
    let mut a = args.clone();
    let id = s(args, "id").to_string();
    if let Some(o) = a.as_object_mut() {
        o.remove("id");
    }
    let e: crate::plugins::items::Edit = serde_json::from_value(a).map_err(|e| format!("欄位格式不對: {e}"))?;
    let it = if id.is_empty() { items(deps)?.create(e)? } else { items(deps)?.update(&id, e)? };
    Ok(
        json!({ "saved": { "id": it.id, "name": it.name, "location": it.location, "warranty_until": it.warranty_until } }),
    )
}

async fn scan_mail_for_items(deps: &Deps, args: &Value) -> Result<Value, String> {
    let it = items(deps)?.clone();
    match s(args, "action") {
        "status" => Ok(json!(it.mail_scan())),
        "stop" => {
            it.stop_mail_scan();
            Ok(json!({ "stopping": true, "progress": it.mail_scan() }))
        }
        "start" => {
            let account = s(args, "account");
            let accounts: Vec<String> = if account.is_empty() { Vec::new() } else { vec![account.to_string()] };
            let q = s(args, "query").to_string();
            let shared = tokio::task::spawn_blocking(move || it.start_mail_scan(&accounts, &q).map(|_| it))
                .await
                .map_err(|e| e.to_string())??;
            let mut st = shared.mail_scan();
            for _ in 0..30 {
                if !st.searching {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                st = shared.mail_scan();
            }
            Ok(json!({
                "started": true,
                "progress": st,
                "note": "在背景進行, 進度可以在物品 App 看到, 或用 action=status 查。加進來的物品有 #郵件匯入 標籤",
            }))
        }
        other => Err(format!("不認得的 action '{other}'(start、status、stop)")),
    }
}

async fn search_mail(deps: &Deps, args: &Value) -> Result<Value, String> {
    let q = s(args, "query").to_string();
    let max = args["max"].as_u64().unwrap_or(10).clamp(1, 30) as usize;
    let want = s(args, "account");
    let accounts: Vec<String> =
        deps.mail.accounts().into_iter().map(|a| a.name).filter(|n| want.is_empty() || n == want).collect();
    if accounts.is_empty() {
        return Err(if want.is_empty() {
            "還沒有設定 Gmail 帳號".into()
        } else {
            format!("沒有帳號 {want}")
        });
    }
    let mut out = Vec::new();
    for a in accounts {
        match deps.mail.request(&a, Job::List { mailbox: None, q: q.clone(), offset: 0 }).await {
            Ok(Out::List(page)) => {
                let items: Vec<Value> = page
                    .items
                    .iter()
                    .take(max)
                    .map(|m| {
                        json!({
                            "id": m.id, "from": m.from, "from_addr": m.from_addr, "subject": m.subject,
                            "date": local_time(m.ts), "unread": m.unread, "starred": m.starred,
                            "in_inbox": m.inbox, "attachment": m.attach, "labels": m.labels,
                        })
                    })
                    .collect();
                out.push(json!({ "account": a, "total": page.total, "messages": items }));
            }
            Ok(_) => out.push(json!({ "account": a, "error": "回應格式不對" })),
            Err(e) => out.push(json!({ "account": a, "error": e })),
        }
    }
    Ok(json!({ "results": out }))
}

/// 用 query 一次最多處理幾封
const MAX_MAIL_ACTION: usize = 500;

async fn mail_action(deps: &Deps, args: &Value) -> Result<Value, String> {
    use crate::plugins::mail::imap::Op;
    let account = s(args, "account");
    if !deps.mail.accounts().iter().any(|a| a.name == account) {
        return Err(format!("沒有帳號 {account}"));
    }
    let action = s(args, "action");
    let op = Op::parse(action).ok_or_else(|| format!("不認得的動作 {action}"))?;
    let query = s(args, "query");
    let given: Vec<u64> = args["ids"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_string).or_else(|| v.as_u64().map(|n| n.to_string())))
        .filter_map(|v| v.trim().parse().ok())
        .collect();
    let (ids, total) = if !given.is_empty() {
        let n = given.len();
        (given, n)
    } else if !query.is_empty() {
        match deps.mail.request(account, Job::Search { q: query.to_string() }).await? {
            Out::Ids(v) => {
                let n = v.len();
                (v.into_iter().take(MAX_MAIL_ACTION).collect(), n)
            }
            _ => return Err("回應格式不對".into()),
        }
    } else {
        return Err("要給 ids 或 query".into());
    };
    if ids.is_empty() {
        return Ok(json!({ "account": account, "action": action, "done": 0, "note": "沒有符合的郵件" }));
    }
    let done = ids.len();
    deps.mail.request(account, Job::Op { ids, op }).await?;
    Ok(json!({
        "account": account,
        "action": action,
        "done": done,
        "remaining": total.saturating_sub(done),
    }))
}

/// 內文最多給模型多少字
const MAX_BODY: usize = 20_000;

async fn read_mail(deps: &Deps, args: &Value) -> Result<Value, String> {
    let account = s(args, "account");
    let id: u64 = s(args, "id").parse().map_err(|_| "id 格式不對".to_string())?;
    let raw = match deps.mail.request(account, Job::Peek { ids: vec![id] }).await? {
        Out::Raws(v) => v.into_iter().next().map(|(_, _, r)| r).ok_or("找不到這封信")?,
        _ => return Err("回應格式不對".into()),
    };
    Ok(mail_summary(&raw))
}

/// 一封信給模型看的內容
pub fn mail_summary(raw: &[u8]) -> Value {
    let Some(m) = mail_parser::MessageParser::default().parse(raw) else {
        return json!({ "error": "無法解析這封信" });
    };
    let addr = |l: Option<mail_parser::AddressList<'_>>| -> Vec<String> {
        l.map(|l| {
            l.mailboxes()
                .map(|x| match (x.name(), x.address()) {
                    (Some(n), Some(e)) if !n.is_empty() => format!("{n} <{e}>"),
                    (_, Some(e)) => e.to_string(),
                    (Some(n), None) => n.to_string(),
                    _ => String::new(),
                })
                .collect()
        })
        .unwrap_or_default()
    };
    let mut text = m
        .body_text(0)
        .map(std::borrow::Cow::into_owned)
        .filter(|t| !t.trim().is_empty())
        .or_else(|| m.body_html(0).map(|h| mail_parser::html_to_text(&h)))
        .unwrap_or_default();
    let cut = text.chars().count() > MAX_BODY;
    if cut {
        text = text.chars().take(MAX_BODY).collect::<String>() + "\n…(後面省略)";
    }
    let attachments: Vec<String> = m.attachments().filter_map(|a| a.attachment_name().map(str::to_string)).collect();
    json!({
        "subject": m.subject().unwrap_or(""),
        "from": addr(m.from()),
        "to": addr(m.to()),
        "cc": addr(m.cc()),
        "date": m.date().map(|d| local_time(d.to_timestamp())).unwrap_or_default(),
        "attachments": attachments,
        "body": text,
    })
}

fn todo_json(deps: &Deps, i: &todo::Item) -> Value {
    json!({
        "id": i.id, "title": i.title, "tags": deps.todo.tag_names(&i.tags), "priority": todo::priority_name(i.priority), "done": i.done,
        "due": i.due, "notes": i.notes, "by": i.by,
        "repeat": i.repeat.as_deref().map(todo::repeat::label),
    })
}

/// tags: 陣列(也接受用逗號分開的字串)
fn tag_args(args: &Value) -> Option<Vec<String>> {
    match &args["tags"] {
        Value::Array(a) => Some(a.iter().filter_map(Value::as_str).map(str::to_string).collect()),
        Value::String(s) => {
            Some(s.split([',', '，', '、']).map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect())
        }
        _ => None,
    }
}

fn list_todos(deps: &Deps, args: &Value) -> Value {
    let all = args["include_done"].as_bool().unwrap_or(false);
    let only = Some(s(args, "tag")).filter(|l| !l.is_empty()).map(|l| deps.todo.find_tag(l).map(|l| l.id));
    if let Some(None) = only {
        let names: Vec<String> = deps.todo.tags().into_iter().map(|l| l.name).collect();
        return json!({ "error": format!("沒有「{}」這個標籤", s(args, "tag")), "tags": names });
    }
    let only = only.flatten();
    let items: Vec<Value> = deps
        .todo
        .list()
        .iter()
        .filter(|i| (all || !i.done) && only.as_ref().is_none_or(|l| i.tags.contains(l)))
        .map(|i| todo_json(deps, i))
        .collect();
    let tags: Vec<String> = deps.todo.tags().into_iter().map(|l| l.name).collect();
    json!({ "tags": tags, "items": items })
}

fn add_todo(deps: &Deps, args: &Value) -> Result<Value, String> {
    let pri = args["priority"].as_u64().unwrap_or(2).clamp(1, 3) as u8;
    let due = Some(s(args, "due").to_string()).filter(|d| !d.is_empty());
    let repeat = Some(s(args, "repeat")).filter(|r| !r.is_empty());
    let it = match tag_args(args) {
        Some(tags) if !tags.is_empty() => {
            deps.todo.add_tagged(&tags, s(args, "title"), pri, due, s(args, "notes"), repeat)?
        }
        _ => deps.todo.add_repeat(s(args, "title"), pri, due, s(args, "notes"), repeat)?,
    };
    Ok(json!({ "added": todo_json(deps, &it) }))
}

fn update_todo(deps: &Deps, args: &Value) -> Result<Value, String> {
    let get = |k: &str| args[k].as_str().map(str::to_string);
    let patch = todo::Patch {
        title: get("title"),
        priority: args["priority"].as_u64().map(|p| p.clamp(1, 3) as u8),
        done: args["done"].as_bool(),
        notes: get("notes"),
        due: get("due"),
        repeat: get("repeat"),
        tags: tag_args(args),
    };
    let it = deps.todo.update(s(args, "id"), patch)?;
    Ok(json!({ "updated": todo_json(deps, &it) }))
}

fn list_events(deps: &Deps, args: &Value) -> Result<Value, String> {
    let date = |k: &str| {
        (!s(args, k).is_empty()).then(|| {
            chrono::NaiveDate::parse_from_str(s(args, k), "%Y-%m-%d").map_err(|_| format!("{k} 的格式是 YYYY-MM-DD"))
        })
    };
    let from = date("from").transpose()?.unwrap_or_else(|| chrono::Local::now().date_naive());
    let to = date("to").transpose()?.unwrap_or(from + chrono::Duration::days(7));
    if to < from || (to - from).num_days() > 366 {
        return Err("日期範圍不對(最多一年)".into());
    }
    let events: Vec<Value> = deps
        .calendar
        .occurrences(from, to)
        .iter()
        .map(|o| {
            json!({
                "id": o.id, "source": o.source, "title": o.title, "when": calendar::when_text(o),
                "start": o.start, "end": o.end, "all_day": o.all_day, "location": o.location,
                "notes": o.notes.chars().take(300).collect::<String>(), "holiday": o.holiday,
                "repeat": o.repeat.as_deref().map(todo::repeat::label),
            })
        })
        .collect();
    let (f, t) = (from.to_string(), to.to_string());
    let todos: Vec<Value> = deps
        .todo
        .list()
        .iter()
        .filter(|i| {
            !i.done && i.due.as_deref().is_some_and(|d| d.get(..10).is_some_and(|d| d >= f.as_str() && d <= t.as_str()))
        })
        .map(|i| todo_json(deps, i))
        .collect();
    Ok(json!({ "from": f, "to": t, "events": events, "todos_due": todos }))
}

fn search_photos(deps: &Deps, args: &Value) -> Result<Value, String> {
    let date = |k: &str| {
        (!s(args, k).is_empty()).then(|| {
            chrono::NaiveDate::parse_from_str(s(args, k), "%Y-%m-%d").map_err(|_| format!("{k} 的格式是 YYYY-MM-DD"))
        })
    };
    let from = date("from").transpose()?;
    let to = date("to").transpose()?;
    let max = args["max"].as_u64().unwrap_or(12).clamp(1, 40) as usize;
    let all = deps.photos.ai_search(s(args, "query"), from, to);
    let total = deps.photos.list().len();
    let described = total - deps.photos.ai_missing().len();
    let enc = |p: &str| {
        p.bytes()
            .map(|b| {
                if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
                    (b as char).to_string()
                } else {
                    format!("%{b:02X}")
                }
            })
            .collect::<String>()
    };
    let items: Vec<Value> = all
        .iter()
        .take(max)
        .map(|p| {
            let alt = p.caption.clone().unwrap_or_else(|| p.path.clone()).replace(['[', ']'], "");
            json!({
                "path": p.path,
                "taken": local_time(p.taken),
                "place": p.place,
                "caption": p.caption,
                "tags": p.tags,
                "video": p.video,
                "md": format!("![{alt}](/photos/thumb?path={}&size=s&v={})", enc(&p.path), p.mtime),
            })
        })
        .collect();
    Ok(json!({ "found": all.len(), "shown": items.len(), "items": items, "photos": total, "described": described,
        "note": if described < total { format!("還有 {} 張照片沒有 AI 描述, 找不到它們(可以用 start_photo_index 開始描述)", total - described) } else { String::new() } }))
}

fn add_event(deps: &Deps, args: &Value) -> Result<Value, String> {
    let opt = |k: &str| Some(s(args, k).to_string()).filter(|v| !v.is_empty());
    let ev = deps.calendar.add(calendar::Input {
        title: opt("title"),
        start: opt("start"),
        end: opt("end"),
        location: opt("location"),
        notes: opt("notes"),
        remind: args["remind"].as_i64(),
        repeat: opt("repeat"),
    })?;
    Ok(json!({ "added": ev }))
}

fn invoice_status(deps: &Deps) -> Value {
    let views = deps.invoice.views();
    let count = |st: &str| views.iter().filter(|v| v.status == st).count();
    let wins: Vec<Value> = views
        .iter()
        .filter(|v| v.status == "won")
        .map(|v| {
            json!({
                "number": v.record.number, "period": v.record.period, "seller": v.record.seller,
                "prize": v.prize, "amount": v.prize_amount, "claim_from": v.claim_from, "claim_to": v.claim_to,
                "claimed": v.record.claimed, "auto_deposit": v.record.auto_deposit,
            })
        })
        .collect();
    json!({
        "total": views.len(),
        "pending": count("pending") + count("waiting"),
        "lost": count("lost"),
        "expired": count("expired"),
        "wins": wins,
        "unknown_mails": deps.invoice.unknown().len(),
    })
}

fn list_music(deps: &Deps, args: &Value) -> Value {
    let max = args["max"].as_u64().unwrap_or(200).clamp(1, 1000) as usize;
    let words: Vec<String> = crate::zhfold::fold(s(args, "query")).split_whitespace().map(String::from).collect();
    let plays = deps.music.plays();
    let mut tracks: Vec<_> = deps
        .music
        .tracks()
        .into_iter()
        .filter(|t| {
            let f = crate::zhfold::fold;
            let hay = format!("{}\n{}\n{}", f(&t.title), f(&t.artist), f(&t.file));
            words.iter().all(|w| hay.contains(w.as_str()))
        })
        .collect();
    let play = |f: &str| plays.get(f).cloned().unwrap_or_default();
    match s(args, "sort") {
        "plays" => tracks.sort_by_key(|t| std::cmp::Reverse(play(&t.file).count)),
        "recent" => tracks.sort_by_key(|t| std::cmp::Reverse(play(&t.file).last)),
        _ => {}
    }
    let total = tracks.len();
    let items: Vec<Value> = tracks
        .iter()
        .take(max)
        .map(|t| {
            let p = play(&t.file);
            json!({
                "file": t.file, "title": t.title, "artist": t.artist, "album": t.album,
                "duration": format!("{}:{:02}", t.duration as u64 / 60, t.duration as u64 % 60),
                "plays": p.count, "last_played": if p.last > 0 { local_time(p.last) } else { String::new() },
            })
        })
        .collect();
    json!({ "total": total, "tracks": items })
}

fn search_notes(deps: &Deps, args: &Value) -> Value {
    let q = s(args, "query");
    if q.is_empty() {
        let items: Vec<Value> = deps
            .notes
            .list()
            .into_iter()
            .take(200)
            .map(|n| json!({ "path": n.path, "modified": local_time(n.modified / 1000), "preview": n.preview }))
            .collect();
        return json!({ "notes": items });
    }
    let items: Vec<Value> = deps
        .notes
        .search(q, 30)
        .into_iter()
        .map(|h| json!({ "path": h.info.path, "modified": local_time(h.info.modified / 1000), "snippet": h.snippet }))
        .collect();
    json!({ "notes": items })
}

fn save_note(deps: &Deps, args: &Value) -> Result<Value, String> {
    let text = args["text"].as_str().unwrap_or("");
    let path = s(args, "path");
    if path.is_empty() {
        let p = deps.notes.create(s(args, "name"), text)?;
        Ok(json!({ "created": p }))
    } else {
        deps.notes.read(path)?;
        deps.notes.write(path, text, None)?;
        Ok(json!({ "saved": path }))
    }
}

fn list_books(deps: &Deps, args: &Value) -> Value {
    let words: Vec<String> = crate::zhfold::fold(s(args, "query")).split_whitespace().map(String::from).collect();
    let mut books: Vec<_> = deps
        .books
        .books()
        .into_iter()
        .filter(|b| {
            let hay = crate::zhfold::fold(&format!("{}\n{}\n{}", b.title, b.author, b.file));
            words.iter().all(|w| hay.contains(w.as_str()))
        })
        .collect();
    books.sort_by(|a, b| b.last_read.cmp(&a.last_read).then_with(|| a.title.cmp(&b.title)));
    let items: Vec<Value> = books
        .iter()
        .take(300)
        .map(|b| {
            json!({
                "title": b.title, "author": b.author, "file": b.file,
                "percent": (b.percent * 1000.0).round() / 10.0,
                "last_read": if b.last_read > 0 { local_time(b.last_read as i64) } else { String::new() },
            })
        })
        .collect();
    json!({ "total": books.len(), "books": items })
}

fn pct(used: u64, total: u64) -> Value {
    if total == 0 { Value::Null } else { json!((used as f64 * 1000.0 / total as f64).round() / 10.0) }
}

fn cluster_status(deps: &Deps) -> Value {
    let snap = deps.cluster.snapshot();
    let nodes: Vec<Value> = snap
        .nodes
        .iter()
        .map(|v| {
            let n = &v.node;
            let mut o = json!({
                "name": n.name, "role": n.role, "online": n.online && !v.stale, "this_machine": n.me,
                "last_seen": local_time(n.last_seen),
            });
            if let Some(i) = &n.info {
                o["os"] = json!(i.os);
                o["cpu_percent"] = json!((i.cpu_usage * 10.0).round() / 10.0);
                o["load"] = json!(i.load);
                o["memory_percent"] = pct(i.mem_used, i.mem_total);
                o["disk_percent"] = pct(i.disk_used, i.disk_total);
                o["disk_free"] = json!(cluster::human_bytes(i.disk_total.saturating_sub(i.disk_used)));
                o["temperature_c"] = json!(i.temp);
                o["uptime"] = json!(cluster::human_duration(i.uptime as i64));
                o["cng6_version"] = json!(i.version);
            }
            o
        })
        .collect();
    json!({
        "connected": snap.connected,
        "nodes": nodes,
        "active_alerts": snap.alerts_active.iter().map(|a| serde_json::to_value(a).unwrap_or_default()).collect::<Vec<_>>(),
    })
}

fn weather(deps: &Deps) -> Value {
    let cities: Vec<Value> = deps
        .weather
        .cities()
        .iter()
        .map(|c| {
            let mut o = json!({ "city": c.loc.name, "updated": c.updated, "error": c.error });
            if let Some(f) = &c.forecast {
                let cur = &f.current;
                o["now"] = json!({
                    "desc": weather::api::describe(cur.code), "temp_c": cur.temp, "feels_c": cur.feels,
                    "precip_mm": cur.precip, "wind_kmh": cur.wind,
                });
                o["days"] = f
                    .daily
                    .iter()
                    .take(5)
                    .map(|d| {
                        json!({
                            "date": d.date, "desc": weather::api::describe(d.code), "max_c": d.max, "min_c": d.min,
                            "rain_chance": d.prob, "precip_mm": d.precip,
                        })
                    })
                    .collect();
                o["alerts"] = serde_json::to_value(&f.alerts).unwrap_or_default();
            }
            o
        })
        .collect();
    json!({ "cities": cities })
}
