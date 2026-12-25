//! 全域搜尋: 一次找音樂、書、筆記、待辦、照片、文件、物品(繁簡、大小寫不分; 空白分開的每個詞都要出現)。
//!
//! - GET /api/search?q=        {groups: [{kind, label, total, items: [{title, sub, key}]}]}
//! - GET /api/search/mail?q=   郵件(Gmail 搜尋, 比較慢, 分開查): 同上的格式, 一個帳號一組
//!
//! App 名稱的比對在網頁上做(網頁本來就有 App 清單)。

use std::time::Duration;

use axum::Json;
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};

use super::server::Services;
use crate::plugins::mail::imap::{Job, Out};
use crate::zhfold::fold;

/// 每一類最多幾筆
const PER_GROUP: usize = 8;
const MAIL_PER_ACCOUNT: usize = 6;
const MAIL_WAIT: Duration = Duration::from_secs(20);

#[derive(Deserialize)]
pub struct SearchQ {
    #[serde(default)]
    q: String,
}

#[derive(Serialize)]
struct Item {
    title: String,
    sub: String,
    /// 打開用的識別(檔名、路徑、id…)
    key: String,
    /// 郵件: 帳號
    #[serde(skip_serializing_if = "String::is_empty")]
    account: String,
}

#[derive(Serialize)]
struct Group {
    kind: &'static str,
    label: String,
    total: usize,
    items: Vec<Item>,
}

fn item(title: impl Into<String>, sub: impl Into<String>, key: impl Into<String>) -> Item {
    Item { title: title.into(), sub: sub.into(), key: key.into(), account: String::new() }
}

/// 每個詞都出現在 fields(摺疊後)裡
fn hit(words: &[String], fields: &[&str]) -> bool {
    let hay = fold(&fields.join("\n"));
    words.iter().all(|w| hay.contains(w.as_str()))
}

fn group(kind: &'static str, label: &str, all: Vec<Item>) -> Option<Group> {
    if all.is_empty() {
        return None;
    }
    let total = all.len();
    Some(Group { kind, label: label.into(), total, items: all.into_iter().take(PER_GROUP).collect() })
}

fn local(ts: i64, fmt: &str) -> String {
    use chrono::TimeZone;
    chrono::Local.timestamp_opt(ts, 0).single().map(|t| t.format(fmt).to_string()).unwrap_or_default()
}

fn search(s: &Services, q: &str) -> Vec<Group> {
    let words: Vec<String> = fold(q).split_whitespace().map(String::from).collect();
    if words.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();

    let music: Vec<Item> = s
        .music
        .tracks()
        .into_iter()
        .filter(|t| hit(&words, &[&t.title, &t.artist, &t.album, &t.file]))
        .map(|t| {
            item(
                &t.title,
                [t.artist.as_str(), t.album.as_str()]
                    .iter()
                    .filter(|x| !x.is_empty())
                    .copied()
                    .collect::<Vec<_>>()
                    .join(" · "),
                &t.file,
            )
        })
        .collect();
    out.extend(group("music", "音樂", music));

    let books: Vec<Item> = s
        .books
        .books()
        .into_iter()
        .filter(|b| hit(&words, &[&b.title, &b.author, &b.file]))
        .map(|b| {
            let mut sub = b.author.clone();
            if b.percent > 0.0 {
                sub = format!("{}{}讀到 {:.0}%", sub, if sub.is_empty() { "" } else { " · " }, b.percent * 100.0);
            }
            item(&b.title, sub, &b.file)
        })
        .collect();
    out.extend(group("books", "書", books));

    let notes: Vec<Item> =
        s.notes.search(q, 50).into_iter().map(|h| item(h.info.title, h.snippet, h.info.path)).collect();
    out.extend(group("notes", "筆記", notes));

    let todos: Vec<Item> = s
        .todo
        .list()
        .into_iter()
        .filter(|i| hit(&words, &[&i.title, &i.notes]))
        .map(|i| {
            let mut sub = format!("優先順序{}", crate::plugins::todo::priority_name(i.priority));
            if let Some(d) = &i.due {
                sub.push_str(&format!(" · 到期 {d}"));
            }
            if i.done {
                sub = format!("已完成 · {sub}");
            }
            item(&i.title, sub, &i.id)
        })
        .collect();
    out.extend(group("todo", "待辦", todos));

    let photos: Vec<Item> = s
        .photos
        .list()
        .into_iter()
        .filter(|p| {
            let d = local(p.taken, "%Y-%m-%d %Y/%-m/%-d %Y年%-m月%-d日");
            hit(&words, &[&p.path, &d])
        })
        .map(|p| item(p.path.rsplit('/').next().unwrap_or(&p.path), local(p.taken, "%Y/%-m/%-d %H:%M"), &p.path))
        .collect();
    out.extend(group("photos", "照片", photos));

    let docs: Vec<Item> = s
        .docs
        .list(q)
        .into_iter()
        .map(|v| {
            let d = v.doc;
            let mut sub = [d.date.as_str(), d.correspondent.as_str(), d.category.as_str()]
                .iter()
                .filter(|x| !x.is_empty())
                .copied()
                .collect::<Vec<_>>()
                .join(" · ");
            if !v.snippet.is_empty() {
                sub = format!("{sub} — {}", v.snippet);
            }
            item(d.title, sub, d.id)
        })
        .collect();
    out.extend(group("docs", "文件", docs));

    let items: Vec<Item> = s
        .items
        .list(q)
        .into_iter()
        .map(|i| {
            let mut sub: Vec<String> =
                [&i.location, &i.brand, &i.model].iter().filter(|x| !x.is_empty()).map(|x| (*x).clone()).collect();
            if !i.disposed.is_empty() {
                sub.insert(0, "已處理".into());
            }
            item(i.name, sub.join(" · "), i.id)
        })
        .collect();
    out.extend(group("items", "物品", items));

    out
}

pub async fn all(State(s): State<Services>, Query(q): Query<SearchQ>) -> Response {
    let groups = tokio::task::spawn_blocking(move || search(&s, &q.q)).await.unwrap_or_default();
    Json(serde_json::json!({ "groups": groups })).into_response()
}

pub async fn mail(State(s): State<Services>, Query(q): Query<SearchQ>) -> Response {
    let q = q.q.trim().to_string();
    let mut groups = Vec::new();
    if !q.is_empty() {
        let accounts: Vec<String> = s.mail.accounts().into_iter().map(|a| a.name).collect();
        let jobs = accounts.iter().map(|a| {
            let job = Job::List { mailbox: None, q: q.clone(), offset: 0 };
            let m = s.mail.clone();
            let a = a.clone();
            async move { (a.clone(), tokio::time::timeout(MAIL_WAIT, m.request(&a, job)).await) }
        });
        for (a, r) in futures_util::future::join_all(jobs).await {
            let label = if accounts.len() > 1 { format!("郵件 · {a}") } else { "郵件".to_string() };
            match r {
                Ok(Ok(Out::List(page))) if !page.items.is_empty() => {
                    let items = page
                        .items
                        .iter()
                        .take(MAIL_PER_ACCOUNT)
                        .map(|m| Item {
                            title: m.subject.clone(),
                            sub: format!("{} · {}", m.from, local(m.ts, "%Y/%-m/%-d")),
                            key: m.id.clone(),
                            account: a.clone(),
                        })
                        .collect();
                    groups.push(Group { kind: "mail", label, total: page.total, items });
                }
                Ok(Ok(_)) => {}
                Ok(Err(e)) => groups.push(Group {
                    kind: "error",
                    label,
                    total: 0,
                    items: vec![item(format!("無法搜尋: {e}"), "", "")],
                }),
                Err(_) => {
                    groups.push(Group { kind: "error", label, total: 0, items: vec![item("搜尋逾時", "", "")] });
                }
            }
        }
    }
    Json(serde_json::json!({ "groups": groups })).into_response()
}
