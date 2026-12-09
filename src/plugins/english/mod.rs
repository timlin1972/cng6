//! English plugin: 英文學習(用 AI)。
//!
//! - 情境對話: 選一個情境(日常、工作、旅遊或自訂), AI 扮演對方用中等程度(B1~B2)的英文對話;
//!   每次回答後 AI 給「更自然的說法」, 結束時給總結(常犯的錯、值得記的說法)
//! - 生字本: 查單字(AI 補上中文、音標、詞性、例句、用法), 加入後用間隔重複法安排複習
//! - 閱讀: 每天 AI 準備兩篇中等程度的短文(一篇自選主題、一篇用到生字本的字), 也可以指定主題;
//!   附中文翻譯、重點單字、理解測驗; 點一句請 AI 解釋文法和片語
//! - 紀錄存在 `english.json`; AI 只放在一台時, 網頁的請求會轉到那台(紀錄也存在那台)

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use ratatui::Frame;
use ratatui::layout::Rect;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::plugin::{Ctx, Plugin, complete_from_help};
use crate::webui::{Card, WebMeta};

const FILE: &str = crate::data_path!("english.json");
const MAX_WORDS: usize = 5000;
const MAX_CHATS: usize = 100;
const MAX_ARTICLES: usize = 200;
const MAX_TURNS: usize = 60;
/// 送給 AI 的對話紀錄只放最近幾句(太長又貴又慢)
const CONTEXT_TURNS: usize = 24;
pub const MAX_TEXT: usize = 600;
const DAY: i64 = 86_400;

const LEVEL: &str = "The learner is a Taiwanese adult at an intermediate level (CEFR B1-B2). \
Use natural, everyday English at that level: common words, clear sentences, no rare idioms. \
All Chinese must be Traditional Chinese as used in Taiwan.";

// ---------------------------------------------------------------- 資料

/// 間隔複習的狀態
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Srs {
    /// 下次複習的時間(unix 秒)
    pub due: i64,
    /// 目前的間隔(天)
    pub interval: f64,
    pub ease: f64,
    /// 連續記得的次數
    pub reps: u32,
    pub lapses: u32,
}

impl Default for Srs {
    fn default() -> Self {
        Self { due: 0, interval: 0.0, ease: 2.3, reps: 0, lapses: 0 }
    }
}

impl Srs {
    /// grade: 0 忘了, 1 模糊, 2 記得
    pub fn grade(&mut self, grade: u8, now: i64) {
        match grade {
            0 => {
                self.reps = 0;
                self.lapses += 1;
                self.interval = 0.0;
                self.ease = (self.ease - 0.2).max(1.3);
                // 十分鐘後再出現
                self.due = now + 600;
                return;
            }
            1 => {
                self.ease = (self.ease - 0.15).max(1.3);
                self.interval = (self.interval * 1.2).max(1.0);
            }
            _ => {
                self.interval = match self.reps {
                    0 => 1.0,
                    1 => 3.0,
                    _ => (self.interval * self.ease).max(self.interval + 1.0),
                };
                self.ease = (self.ease + 0.05).min(2.8);
                self.reps += 1;
            }
        }
        self.interval = self.interval.min(365.0);
        self.due = now + (self.interval * DAY as f64) as i64;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Word {
    #[serde(default)]
    pub id: String,
    pub word: String,
    #[serde(default)]
    pub ipa: String,
    #[serde(default)]
    pub pos: String,
    #[serde(default)]
    pub meaning: String,
    #[serde(default)]
    pub example: String,
    #[serde(default)]
    pub example_zh: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub added: i64,
    #[serde(default)]
    pub srs: Srs,
}

/// AI 標出的難字
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Hint {
    pub en: String,
    pub zh: String,
}

/// 對學習者那句話的建議
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Fix {
    pub ok: bool,
    #[serde(default)]
    pub better: String,
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Turn {
    /// "ai" 或 "me"
    pub role: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub zh: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub words: Vec<Hint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fix: Option<Fix>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Mistake {
    pub said: String,
    pub better: String,
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Summary {
    #[serde(default)]
    pub comment: String,
    #[serde(default)]
    pub mistakes: Vec<Mistake>,
    #[serde(default)]
    pub phrases: Vec<Hint>,
}

/// 情境(網頁送來的說明)
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Scene {
    /// 分類: 日常、工作、旅遊、自訂
    #[serde(default)]
    pub group: String,
    /// 中文標題
    pub title: String,
    /// 給 AI 的說明(英文或中文都可以)
    #[serde(default)]
    pub setting: String,
    /// 由 AI 想一個情境(title 與 setting 由 AI 填)
    #[serde(default, skip_serializing)]
    pub invent: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Chat {
    pub id: String,
    pub scene: Scene,
    pub created: i64,
    #[serde(default)]
    pub updated: i64,
    #[serde(default)]
    pub turns: Vec<Turn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<Summary>,
}

/// 清單用的簡短資料
#[derive(Debug, Clone, Serialize)]
pub struct ChatMeta {
    pub id: String,
    pub scene: Scene,
    pub created: i64,
    pub updated: i64,
    pub turns: usize,
    pub ended: bool,
}

/// 每天做了多少
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Day {
    #[serde(default)]
    pub said: u32,
    #[serde(default)]
    pub reviewed: u32,
    #[serde(default)]
    pub added: u32,
    #[serde(default)]
    pub read: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Para {
    pub en: String,
    #[serde(default)]
    pub zh: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Question {
    pub q: String,
    pub options: Vec<String>,
    pub answer: usize,
    #[serde(default)]
    pub explain: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Article {
    pub id: String,
    /// 每日文章的日期(指定主題的也記下當天)
    pub date: String,
    /// "daily" 或 "topic"
    #[serde(default)]
    pub kind: String,
    pub title: String,
    #[serde(default)]
    pub title_zh: String,
    /// 分類(中文, 例如 職場、旅遊)
    #[serde(default)]
    pub topic: String,
    pub paras: Vec<Para>,
    #[serde(default)]
    pub vocab: Vec<Hint>,
    #[serde(default)]
    pub questions: Vec<Question>,
    #[serde(default)]
    pub created: i64,
    #[serde(default)]
    pub read: bool,
}

/// 清單用
#[derive(Debug, Clone, Serialize)]
pub struct ArticleMeta {
    pub id: String,
    pub date: String,
    pub kind: String,
    pub title: String,
    pub title_zh: String,
    pub topic: String,
    pub words: usize,
    pub read: bool,
}

/// 一句話的解釋
#[derive(Debug, Clone, Serialize, PartialEq, Default)]
pub struct Explain {
    pub zh: String,
    pub points: Vec<Hint>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct Store {
    #[serde(default)]
    words: Vec<Word>,
    #[serde(default)]
    chats: Vec<Chat>,
    #[serde(default)]
    articles: Vec<Article>,
    /// "2026-12-09" → 那天的紀錄
    #[serde(default)]
    days: std::collections::BTreeMap<String, Day>,
}

// ---------------------------------------------------------------- 工具

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64)
}

fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

fn new_id() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.subsec_nanos());
    format!("{:x}{:05x}{:x}", now(), nanos >> 12, SEQ.fetch_add(1, Ordering::Relaxed) % 256)
}

/// 去掉控制字元、收掉多餘空白、限制長度
pub fn clean(s: &str, max: usize) -> String {
    let s: String = s.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    s.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(max).collect()
}

fn text(v: &Value, k: &str, max: usize) -> String {
    clean(v[k].as_str().unwrap_or(""), max)
}

/// 單字比對用: 小寫、去掉頭尾標點
pub fn key(word: &str) -> String {
    word.trim().trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase()
}

fn hints(v: &Value) -> Vec<Hint> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|h| {
            let en = text(h, "en", 60);
            let zh = text(h, "zh", 60);
            (!en.is_empty() && !zh.is_empty()).then_some(Hint { en, zh })
        })
        .take(8)
        .collect()
}

fn fix(v: &Value) -> Option<Fix> {
    v.is_object().then(|| {
        let better = text(v, "better", MAX_TEXT);
        let note = text(v, "note", 300);
        // 沒有更好的說法就算對
        let ok = v["ok"].as_bool().unwrap_or(true) || better.is_empty();
        // 說得對時 note 是中文的補充(另一種說法、語氣差別)
        Fix { ok, better: if ok { String::new() } else { better }, note }
    })
}

fn scene_text(s: &Scene) -> String {
    let setting = if s.setting.is_empty() { &s.title } else { &s.setting };
    format!("Scenario ({}): {}", s.title, setting)
}

fn transcript(turns: &[Turn]) -> String {
    let skip = turns.len().saturating_sub(CONTEXT_TURNS);
    turns[skip..]
        .iter()
        .map(|t| format!("{}: {}", if t.role == "ai" { "You" } else { "Learner" }, t.text))
        .collect::<Vec<_>>()
        .join("\n")
}

// ---------------------------------------------------------------- 給 AI 的指示

fn open_prompt(s: &Scene) -> String {
    if s.invent {
        let group = if s.group.is_empty() { "daily life, work or travel" } else { &s.group };
        return format!(
            "You are an English conversation partner doing a role-play with a learner.\n{LEVEL}\n\n\
Invent a realistic, specific role-play scenario in this area: {group}. Avoid these recent ones: {}.\n\
Decide who you are and who the learner is, then start the conversation with your first line, in role. \
Keep it short (1-2 sentences) and end with something the learner can respond to.\n\n\
Return JSON: {{\"title\": \"short scenario title in Traditional Chinese (max 12 characters)\", \
\"setting\": \"one or two English sentences describing the situation, your role and the learner's role\", \
\"reply\": \"your first line\", \"zh\": \"its Traditional Chinese translation\", \
\"words\": [{{\"en\": \"a word or phrase in your line that may be hard at B1\", \"zh\": \"its meaning\"}}] (0-3 items)}}",
            if s.setting.is_empty() { "(none)" } else { &s.setting }
        );
    }
    format!(
        "You are an English conversation partner doing a role-play with a learner.\n{LEVEL}\n\n{}\n\n\
Decide a fitting role for yourself (the other person in this scenario) and start the conversation \
with your first line, in role. Keep it short (1-2 sentences) and end with something the learner can respond to.\n\n\
Return JSON: {{\"reply\": \"your first line\", \"zh\": \"its Traditional Chinese translation\", \
\"words\": [{{\"en\": \"a word or phrase in your line that may be hard at B1\", \"zh\": \"its meaning\"}}] (0-3 items)}}",
        scene_text(s)
    )
}

fn turn_prompt(s: &Scene, turns: &[Turn], said: &str) -> String {
    format!(
        "You are an English conversation partner doing a role-play with a learner.\n{LEVEL}\n\n{}\n\n\
Conversation so far:\n{}\n\nThe learner just said: \"{said}\"\n\n\
1. Check the learner's sentence. It may come from speech recognition, so ignore capitalization, punctuation \
and obvious recognition slips. If it has a grammar mistake, a wrong word, or sounds unnatural, give a more \
natural way to say the same thing (keep their meaning and level), and in the note explain in Traditional Chinese, \
like a friendly tutor, what was wrong or unnatural and why the better version works (1-3 sentences; mention the \
grammar point or the nuance). If the learner wrote Chinese or mixed Chinese because they were stuck, give the \
English way to say it and explain the key words in Chinese. If it is already fine, set ok to true and use the note \
for one short tip in Traditional Chinese (another common way to say it, or a nuance worth knowing), or leave it empty.\n\
2. Reply in role, naturally, 1-3 sentences, and keep the conversation going (ask a question or move the \
situation forward). If the learner seems to want to end, close the conversation politely.\n\n\
Return JSON: {{\"check\": {{\"ok\": true or false, \"better\": \"more natural version, empty if ok\", \
\"note\": \"explanation or tip in Traditional Chinese\"}}, \"reply\": \"your reply\", \
\"zh\": \"Traditional Chinese translation of your reply\", \
\"words\": [{{\"en\": \"a word or phrase in your reply that may be hard at B1\", \"zh\": \"its meaning\"}}] (0-3 items)}}",
        scene_text(s),
        transcript(turns),
    )
}

fn summary_prompt(s: &Scene, turns: &[Turn]) -> String {
    format!(
        "A learner just finished an English role-play conversation with you.\n{LEVEL}\n\n{}\n\nConversation:\n{}\n\n\
Give feedback to the learner in Traditional Chinese:\n\
- comment: 2-3 sentences of overall feedback (what went well, what to work on)\n\
- mistakes: up to 5 of the learner's most useful mistakes to learn from (what they said, a better way, short note)\n\
- phrases: 3-6 useful English phrases for this kind of situation (from the conversation or that they could have used)\n\n\
Return JSON: {{\"comment\": \"...\", \"mistakes\": [{{\"said\": \"...\", \"better\": \"...\", \"note\": \"...\"}}], \
\"phrases\": [{{\"en\": \"...\", \"zh\": \"...\"}}]}}",
        scene_text(s),
        transcript(turns),
    )
}

fn lookup_prompt(word: &str, context: &str) -> String {
    let ctx = if context.is_empty() {
        String::new()
    } else {
        format!("It appeared in this sentence: \"{context}\". Explain the meaning used there.\n")
    };
    format!(
        "Explain the English word or phrase \"{word}\" for a learner.\n{LEVEL}\n{ctx}\n\
- word: the dictionary form (e.g. \"went\" -> \"go\", but keep phrases like \"look forward to\" as phrases)\n\
- ipa: American IPA, like /ˈæp.əl/ (empty for long phrases)\n\
- pos: part of speech, short (n., v., adj., adv., phr., ...)\n\
- meaning: concise Traditional Chinese meaning; separate different senses with ；\n\
- example: one natural example sentence, about daily life, work or travel\n\
- example_zh: its Traditional Chinese translation\n\
- note: a short usage note in Traditional Chinese (common collocations, formal/informal, easily confused words); may be empty\n\
If it is not an English word or phrase, return {{\"error\": \"reason in Traditional Chinese\"}}.\n\n\
Return JSON: {{\"word\": \"\", \"ipa\": \"\", \"pos\": \"\", \"meaning\": \"\", \"example\": \"\", \"example_zh\": \"\", \"note\": \"\"}}"
    )
}

fn article_prompt(topic: &str, avoid: &[String], words: &[String]) -> String {
    let topic = if topic.is_empty() {
        "Choose an interesting topic yourself. Vary between: daily life, work and business communication \
(meetings, email, teamwork), travel, technology, health, food, culture, science, money, and stories."
            .to_string()
    } else {
        format!("Topic requested by the learner: \"{topic}\".")
    };
    let avoid = if avoid.is_empty() {
        String::new()
    } else {
        format!("Do not repeat these recent titles: {}.\n", avoid.join("; "))
    };
    let words = if words.is_empty() {
        String::new()
    } else {
        format!("The learner is reviewing these words; use as many as fit naturally: {}.\n", words.join(", "))
    };
    format!(
        "Write a short English reading article for a learner.\n{LEVEL}\n\n{topic}\n{avoid}{words}\
Length 250-350 words in 4-6 paragraphs. Write an explainer, a story, practical tips or general knowledge. \
Do not present invented facts as real news, and do not invent quotes from real people.\n\n\
Return JSON: {{\"title\": \"English title\", \"title_zh\": \"Traditional Chinese title\", \
\"topic\": \"short category in Traditional Chinese, like 職場, 旅遊, 科技, 生活\", \
\"paras\": [{{\"en\": \"paragraph\", \"zh\": \"its Traditional Chinese translation\"}}], \
\"vocab\": [{{\"en\": \"useful word or phrase from the article\", \"zh\": \"meaning\"}}] (5-8 items), \
\"questions\": [{{\"q\": \"comprehension question in English\", \"options\": [\"A\", \"B\", \"C\", \"D\"], \
\"answer\": index of the correct option (0-3), \"explain\": \"short explanation in Traditional Chinese\"}}] (3 items)}}"
    )
}

fn explain_prompt(sentence: &str, context: &str) -> String {
    format!(
        "Explain this English sentence for a learner.\n{LEVEL}\n\nSentence: \"{sentence}\"\n\
Context: \"{context}\"\n\n\
Give a natural Traditional Chinese translation, then 2-5 points about grammar, phrases or word choices in it that \
a B1 learner should notice, each with the English part and a short explanation in Traditional Chinese.\n\n\
Return JSON: {{\"zh\": \"translation\", \"points\": [{{\"en\": \"part of the sentence\", \"zh\": \"explanation\"}}]}}"
    )
}

pub fn parse_article(v: &Value) -> Result<Article, String> {
    let paras: Vec<Para> = v["paras"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| {
            let en = text(p, "en", 2000);
            (!en.is_empty()).then(|| Para { en, zh: text(p, "zh", 2000) })
        })
        .take(10)
        .collect();
    let title = text(v, "title", 120);
    if paras.is_empty() || title.is_empty() {
        return Err("AI 沒有寫出文章".into());
    }
    let questions = v["questions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|q| {
            let options: Vec<String> =
                q["options"].as_array()?.iter().filter_map(|o| o.as_str()).map(|o| clean(o, 200)).take(4).collect();
            let answer = q["answer"].as_u64()? as usize;
            let question = text(q, "q", 300);
            (options.len() >= 2 && answer < options.len() && !question.is_empty()).then(|| Question {
                q: question,
                options,
                answer,
                explain: text(q, "explain", 300),
            })
        })
        .take(5)
        .collect();
    Ok(Article {
        title,
        title_zh: text(v, "title_zh", 120),
        topic: text(v, "topic", 12),
        paras,
        vocab: hints(&v["vocab"]),
        questions,
        ..Default::default()
    })
}

fn check_prompt(word: &str, meaning: &str, sentence: &str) -> String {
    format!(
        "A learner wrote a sentence to practice the word \"{word}\" ({meaning}).\n{LEVEL}\n\n\
Sentence: \"{sentence}\"\n\n\
Check if the word is used correctly and the sentence is natural. If not, give a corrected, natural version \
(keep their idea) and explain briefly in Traditional Chinese. If it is good, set ok to true and give a short \
encouraging note in Traditional Chinese.\n\n\
Return JSON: {{\"ok\": true or false, \"better\": \"corrected sentence, empty if ok\", \"note\": \"...\"}}"
    )
}

pub fn parse_word(v: &Value) -> Result<Word, String> {
    if let Some(e) = v["error"].as_str().filter(|e| !e.is_empty()) {
        return Err(clean(e, 200));
    }
    let w = Word {
        word: text(v, "word", 60),
        ipa: text(v, "ipa", 60),
        pos: text(v, "pos", 20),
        meaning: text(v, "meaning", 200),
        example: text(v, "example", 300),
        example_zh: text(v, "example_zh", 300),
        note: text(v, "note", 300),
        ..Default::default()
    };
    if w.word.is_empty() || w.meaning.is_empty() {
        return Err("AI 沒有給出解釋".into());
    }
    Ok(w)
}

pub fn parse_reply(v: &Value) -> Result<Turn, String> {
    let reply = text(v, "reply", MAX_TEXT * 2);
    if reply.is_empty() {
        return Err("AI 沒有回答".into());
    }
    let words = hints(&v["words"]).into_iter().take(3).collect();
    Ok(Turn { role: "ai".into(), text: reply, zh: text(v, "zh", MAX_TEXT * 2), words, fix: None })
}

pub fn parse_summary(v: &Value) -> Summary {
    Summary {
        comment: text(v, "comment", 600),
        mistakes: v["mistakes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| {
                let said = text(m, "said", MAX_TEXT);
                let better = text(m, "better", MAX_TEXT);
                (!said.is_empty() && !better.is_empty()).then(|| Mistake { said, better, note: text(m, "note", 300) })
            })
            .take(5)
            .collect(),
        phrases: hints(&v["phrases"]).into_iter().take(6).collect(),
    }
}

// ---------------------------------------------------------------- 共用狀態

struct Inner {
    ai: crate::plugins::ai::Shared,
    file: Mutex<PathBuf>,
    store: Mutex<Store>,
    ver: AtomicU64,
    /// 正在準備今天的文章
    preparing: std::sync::atomic::AtomicBool,
    /// 上次準備失敗的原因(下次打開再試)
    prepare_err: Mutex<String>,
}

#[derive(Clone)]
pub struct Shared(Arc<Inner>);

/// 給網頁的統計
#[derive(Debug, Clone, Serialize)]
pub struct Stats {
    pub words: usize,
    pub due: usize,
    pub today: Day,
    /// 連續幾天有練習(到今天或昨天為止)
    pub streak: u32,
}

impl Shared {
    pub fn new(ai: crate::plugins::ai::Shared) -> Self {
        let s = Self(Arc::new(Inner {
            ai,
            file: Mutex::new(PathBuf::from(FILE)),
            store: Mutex::new(Store::default()),
            ver: AtomicU64::new(1),
            preparing: Default::default(),
            prepare_err: Default::default(),
        }));
        s.reload();
        s
    }

    fn reload(&self) {
        let path = self.0.file.lock().unwrap().clone();
        let store = std::fs::read_to_string(&path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        *self.0.store.lock().unwrap() = store;
        self.0.ver.fetch_add(1, Ordering::Relaxed);
    }

    pub fn version(&self) -> u64 {
        self.0.ver.load(Ordering::Relaxed)
    }

    /// 改資料並存檔(在鎖裡寫檔, 不會有兩個同時寫)
    fn edit<T>(&self, f: impl FnOnce(&mut Store) -> Result<T, String>) -> Result<T, String> {
        let mut st = self.0.store.lock().unwrap();
        let mut copy = st.clone();
        let r = f(&mut copy)?;
        let path = self.0.file.lock().unwrap().clone();
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let tmp = path.with_extension("json.tmp");
        let json = serde_json::to_string(&copy).map_err(|e| e.to_string())?;
        std::fs::write(&tmp, json).and_then(|()| std::fs::rename(&tmp, &path)).map_err(|e| format!("無法存檔: {e}"))?;
        *st = copy;
        self.0.ver.fetch_add(1, Ordering::Relaxed);
        Ok(r)
    }

    fn count(st: &mut Store, f: impl FnOnce(&mut Day)) {
        f(st.days.entry(today()).or_default());
        // 只留一年
        while st.days.len() > 400 {
            let first = st.days.keys().next().cloned().unwrap_or_default();
            st.days.remove(&first);
        }
    }

    pub fn stats(&self) -> Stats {
        let st = self.0.store.lock().unwrap();
        let t = now();
        let active = |d: &Day| d.said + d.reviewed + d.added + d.read > 0;
        let mut streak = 0;
        let mut day = chrono::Local::now().date_naive();
        // 今天還沒練習不算斷
        if !st.days.get(&day.format("%Y-%m-%d").to_string()).is_some_and(active) {
            day = day.pred_opt().unwrap_or(day);
        }
        while st.days.get(&day.format("%Y-%m-%d").to_string()).is_some_and(active) {
            streak += 1;
            day = day.pred_opt().unwrap_or(day);
        }
        Stats {
            words: st.words.len(),
            due: st.words.iter().filter(|w| w.srs.due <= t).count(),
            today: st.days.get(&today()).cloned().unwrap_or_default(),
            streak,
        }
    }

    // ---- 生字本 ----

    pub fn words(&self) -> Vec<Word> {
        self.0.store.lock().unwrap().words.clone()
    }

    /// 查單字(不存)。會花幾秒, 不要在 async 裡直接呼叫
    pub fn lookup(&self, word: &str, context: &str) -> Result<Word, String> {
        let word = clean(word, 60);
        if key(&word).is_empty() {
            return Err("請輸入單字".into());
        }
        let v = self.0.ai.ask_json(&lookup_prompt(&word, &clean(context, MAX_TEXT)))?;
        parse_word(&v)
    }

    /// 加入生字本(已經有的回傳原本那筆)
    pub fn add_word(&self, w: Word) -> Result<Word, String> {
        let mut w = Word {
            word: clean(&w.word, 60),
            ipa: clean(&w.ipa, 60),
            pos: clean(&w.pos, 20),
            meaning: clean(&w.meaning, 200),
            example: clean(&w.example, 300),
            example_zh: clean(&w.example_zh, 300),
            note: clean(&w.note, 300),
            ..Default::default()
        };
        if key(&w.word).is_empty() || w.meaning.is_empty() {
            return Err("單字和意思不能空白".into());
        }
        self.edit(|st| {
            if let Some(old) = st.words.iter().find(|o| key(&o.word) == key(&w.word)) {
                return Ok(old.clone());
            }
            if st.words.len() >= MAX_WORDS {
                return Err(format!("生字本最多 {MAX_WORDS} 個"));
            }
            w.id = new_id();
            w.added = now();
            st.words.insert(0, w.clone());
            Self::count(st, |d| d.added += 1);
            Ok(w)
        })
    }

    pub fn remove_word(&self, id: &str) -> Result<(), String> {
        self.edit(|st| {
            let n = st.words.len();
            st.words.retain(|w| w.id != id);
            if st.words.len() == n { Err("找不到這個單字".into()) } else { Ok(()) }
        })
    }

    pub fn review(&self, id: &str, grade: u8) -> Result<Word, String> {
        self.edit(|st| {
            let w = st.words.iter_mut().find(|w| w.id == id).ok_or("找不到這個單字")?;
            w.srs.grade(grade.min(2), now());
            let w = w.clone();
            Self::count(st, |d| d.reviewed += 1);
            Ok(w)
        })
    }

    /// 造句練習: AI 看用法對不對。會花幾秒
    pub fn check(&self, id: &str, sentence: &str) -> Result<Fix, String> {
        let sentence = clean(sentence, MAX_TEXT);
        if sentence.is_empty() {
            return Err("請先造一個句子".into());
        }
        let w = self.words().into_iter().find(|w| w.id == id).ok_or("找不到這個單字")?;
        let v = self.0.ai.ask_json(&check_prompt(&w.word, &w.meaning, &sentence))?;
        let ok = v["ok"].as_bool().unwrap_or(false);
        Ok(Fix {
            ok,
            better: if ok { String::new() } else { text(&v, "better", MAX_TEXT) },
            note: text(&v, "note", 300),
        })
    }

    // ---- 對話 ----

    pub fn chats(&self) -> Vec<ChatMeta> {
        self.0
            .store
            .lock()
            .unwrap()
            .chats
            .iter()
            .map(|c| ChatMeta {
                id: c.id.clone(),
                scene: c.scene.clone(),
                created: c.created,
                updated: c.updated,
                turns: c.turns.iter().filter(|t| t.role == "me").count(),
                ended: c.summary.is_some(),
            })
            .collect()
    }

    pub fn chat(&self, id: &str) -> Option<Chat> {
        self.0.store.lock().unwrap().chats.iter().find(|c| c.id == id).cloned()
    }

    /// 開始新的對話(AI 先開口)。會花幾秒
    pub fn start(&self, scene: Scene) -> Result<Chat, String> {
        let mut scene = Scene {
            group: clean(&scene.group, 20),
            title: clean(&scene.title, 40),
            setting: clean(&scene.setting, MAX_TEXT),
            invent: scene.invent,
        };
        if scene.invent {
            // 避免想出和最近一樣的
            let recent: Vec<String> =
                self.0.store.lock().unwrap().chats.iter().take(8).map(|c| c.scene.title.clone()).collect();
            scene.setting = recent.join("; ");
        } else if scene.title.is_empty() {
            return Err("請選一個情境".into());
        }
        let v = self.0.ai.ask_json(&open_prompt(&scene))?;
        if scene.invent {
            scene.title = text(&v, "title", 40);
            scene.setting = text(&v, "setting", MAX_TEXT);
            scene.invent = false;
            if scene.title.is_empty() || scene.setting.is_empty() {
                return Err("AI 沒有想出情境, 再試一次".into());
            }
        }
        let first = parse_reply(&v)?;
        let t = now();
        let chat = Chat { id: new_id(), scene, created: t, updated: t, turns: vec![first], summary: None };
        self.edit(|st| {
            st.chats.insert(0, chat.clone());
            st.chats.truncate(MAX_CHATS);
            Ok(chat)
        })
    }

    /// 說一句, AI 檢查並回答。會花幾秒
    pub fn say(&self, id: &str, said: &str) -> Result<Chat, String> {
        let said = clean(said, MAX_TEXT);
        if said.is_empty() {
            return Err("請輸入要說的話".into());
        }
        let chat = self.chat(id).ok_or("找不到這個對話")?;
        if chat.summary.is_some() {
            return Err("這個對話已經結束".into());
        }
        if chat.turns.len() >= MAX_TURNS {
            return Err("這個對話已經很長了, 請結束後開新的".into());
        }
        let v = self.0.ai.ask_json(&turn_prompt(&chat.scene, &chat.turns, &said))?;
        let reply = parse_reply(&v)?;
        let me = Turn { role: "me".into(), text: said, zh: String::new(), words: vec![], fix: fix(&v["check"]) };
        self.edit(|st| {
            let c = st.chats.iter_mut().find(|c| c.id == id).ok_or("找不到這個對話")?;
            c.turns.push(me);
            c.turns.push(reply);
            c.updated = now();
            let c = c.clone();
            Self::count(st, |d| d.said += 1);
            Ok(c)
        })
    }

    /// 結束對話並總結。會花幾秒
    pub fn end(&self, id: &str) -> Result<Chat, String> {
        let chat = self.chat(id).ok_or("找不到這個對話")?;
        if chat.summary.is_some() {
            return Ok(chat);
        }
        let summary = if chat.turns.iter().any(|t| t.role == "me") {
            parse_summary(&self.0.ai.ask_json(&summary_prompt(&chat.scene, &chat.turns))?)
        } else {
            Summary { comment: "這次沒有說話, 下次試試看吧。".into(), ..Default::default() }
        };
        self.edit(|st| {
            let c = st.chats.iter_mut().find(|c| c.id == id).ok_or("找不到這個對話")?;
            c.summary = Some(summary);
            c.updated = now();
            Ok(c.clone())
        })
    }

    // ---- 閱讀 ----

    pub fn articles(&self) -> Vec<ArticleMeta> {
        self.0
            .store
            .lock()
            .unwrap()
            .articles
            .iter()
            .map(|a| ArticleMeta {
                id: a.id.clone(),
                date: a.date.clone(),
                kind: a.kind.clone(),
                title: a.title.clone(),
                title_zh: a.title_zh.clone(),
                topic: a.topic.clone(),
                words: a.paras.iter().map(|p| p.en.split_whitespace().count()).sum(),
                read: a.read,
            })
            .collect()
    }

    pub fn article(&self, id: &str) -> Option<Article> {
        self.0.store.lock().unwrap().articles.iter().find(|a| a.id == id).cloned()
    }

    pub fn preparing(&self) -> bool {
        self.0.preparing.load(Ordering::Relaxed)
    }

    pub fn prepare_error(&self) -> String {
        self.0.prepare_err.lock().unwrap().clone()
    }

    /// 今天的文章還沒準備好就在背景準備(打開閱讀時呼叫)
    pub fn ensure_daily(&self) {
        let have = self.0.store.lock().unwrap().articles.iter().any(|a| a.kind == "daily" && a.date == today());
        if have || !self.0.ai.configured() || self.0.preparing.swap(true, Ordering::SeqCst) {
            return;
        }
        let me = self.clone();
        std::thread::spawn(move || {
            let r = me.prepare_daily();
            *me.0.prepare_err.lock().unwrap() = r.err().unwrap_or_default();
            me.0.preparing.store(false, Ordering::SeqCst);
            me.0.ver.fetch_add(1, Ordering::Relaxed);
        });
    }

    fn recent_titles(&self) -> Vec<String> {
        self.0.store.lock().unwrap().articles.iter().take(20).map(|a| a.title.clone()).collect()
    }

    /// 今天的兩篇: 一篇 AI 自選主題, 一篇用到生字本裡要複習的字(生字不夠就再一篇自選)
    fn prepare_daily(&self) -> Result<(), String> {
        let words: Vec<String> = {
            let st = self.0.store.lock().unwrap();
            let mut ws: Vec<&Word> = st.words.iter().collect();
            ws.sort_by_key(|w| w.srs.due);
            ws.into_iter().take(8).map(|w| w.word.clone()).collect()
        };
        let mut avoid = self.recent_titles();
        let first = self.0.ai.ask_json(&article_prompt("", &avoid, &[]))?;
        let first = parse_article(&first)?;
        avoid.insert(0, first.title.clone());
        let words = if words.len() >= 4 { words } else { vec![] };
        let second = self.0.ai.ask_json(&article_prompt("", &avoid, &words)).and_then(|v| parse_article(&v));
        let date = today();
        self.edit(|st| {
            // 同時有別的請求已經準備好了: 不要重複
            if st.articles.iter().any(|a| a.kind == "daily" && a.date == date) {
                return Ok(());
            }
            let list = std::iter::once(first).chain(second.ok());
            for (i, mut a) in list.enumerate() {
                a.id = format!("{}{i}", new_id());
                a.date = date.clone();
                a.kind = "daily".into();
                a.created = now();
                st.articles.insert(i, a);
            }
            st.articles.truncate(MAX_ARTICLES);
            Ok(())
        })
    }

    /// 指定主題寫一篇。會花十幾秒
    pub fn write(&self, topic: &str) -> Result<Article, String> {
        let topic = clean(topic, 100);
        if topic.is_empty() {
            return Err("請輸入主題".into());
        }
        let mut a = parse_article(&self.0.ai.ask_json(&article_prompt(&topic, &self.recent_titles(), &[]))?)?;
        a.id = new_id();
        a.date = today();
        a.kind = "topic".into();
        a.created = now();
        self.edit(|st| {
            st.articles.insert(0, a.clone());
            st.articles.truncate(MAX_ARTICLES);
            Ok(a)
        })
    }

    pub fn mark_read(&self, id: &str) -> Result<(), String> {
        self.edit(|st| {
            let a = st.articles.iter_mut().find(|a| a.id == id).ok_or("找不到這篇文章")?;
            if !a.read {
                a.read = true;
                Self::count(st, |d| d.read += 1);
            }
            Ok(())
        })
    }

    pub fn remove_article(&self, id: &str) -> Result<(), String> {
        self.edit(|st| {
            let n = st.articles.len();
            st.articles.retain(|a| a.id != id);
            if st.articles.len() == n { Err("找不到這篇文章".into()) } else { Ok(()) }
        })
    }

    /// 解釋一句話。會花幾秒
    pub fn explain(&self, sentence: &str, context: &str) -> Result<Explain, String> {
        let sentence = clean(sentence, MAX_TEXT);
        if sentence.is_empty() {
            return Err("沒有句子".into());
        }
        let v = self.0.ai.ask_json(&explain_prompt(&sentence, &clean(context, 2000)))?;
        let zh = text(&v, "zh", 600);
        if zh.is_empty() {
            return Err("AI 沒有給出解釋".into());
        }
        Ok(Explain { zh, points: hints(&v["points"]) })
    }

    pub fn remove_chat(&self, id: &str) -> Result<(), String> {
        self.edit(|st| {
            let n = st.chats.len();
            st.chats.retain(|c| c.id != id);
            if st.chats.len() == n { Err("找不到這個對話".into()) } else { Ok(()) }
        })
    }
}

// ---------------------------------------------------------------- plugin

pub struct English {
    shared: Shared,
}

impl English {
    pub fn new(shared: Shared) -> Self {
        Self { shared }
    }
}

impl Plugin for English {
    fn name(&self) -> &str {
        "english"
    }

    fn description(&self) -> &str {
        "英文: AI 情境對話、生字本與每日複習、每日閱讀"
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![("status", "生字、今天要複習的數量、連續天數"), ("words", "列出生字本"), ("articles", "列出閱讀過的文章")]
    }

    fn complete(&self, args: &[&str]) -> Vec<(String, String)> {
        complete_from_help(&self.help(), args)
    }

    fn settings(&self) -> Vec<(&str, &str, String)> {
        vec![("file", "紀錄存放的檔案", FILE.into())]
    }

    fn apply_setting(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "file" if !value.trim().is_empty() => {
                *self.shared.0.file.lock().unwrap() = PathBuf::from(value.trim());
                self.shared.reload();
                Ok(())
            }
            _ => Err(format!("不支援的設定 '{key}'")),
        }
    }

    fn handle_command(&mut self, args: &[&str], ctx: &mut Ctx) {
        match args {
            [] | ["status"] => {
                let s = self.shared.stats();
                ctx.info(format!(
                    "  生字 {} 個, 今天要複習 {} 個, 連續 {} 天; 今天說了 {} 句、複習 {} 次",
                    s.words, s.due, s.streak, s.today.said, s.today.reviewed
                ));
            }
            ["words"] => {
                let words = self.shared.words();
                if words.is_empty() {
                    ctx.info("  生字本是空的(到網頁的「英文」加入)");
                }
                for w in words {
                    ctx.info(format!("  {}  {}  {}", w.word, w.pos, w.meaning));
                }
            }
            ["articles"] => {
                for a in self.shared.articles() {
                    ctx.info(format!("  {} {} {}{}", a.date, a.topic, a.title, if a.read { " (讀過)" } else { "" }));
                }
            }
            _ => ctx.error("用法: 輸入 'help english' 查看"),
        }
    }

    fn web_meta(&self) -> Option<WebMeta> {
        Some(WebMeta::new("英文", "english", "indigo"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("english")
    }

    fn web_card(&self) -> Option<Card> {
        let s = self.shared.stats();
        Some(Card::new().summary(if s.words == 0 {
            "情境對話、生字本".to_string()
        } else {
            format!("生字 {} 個 · 今天要複習 {} 個", s.words, s.due)
        }))
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn spaced_repetition() {
        let mut s = Srs::default();
        s.grade(2, 0);
        assert_eq!((s.reps, s.due), (1, DAY));
        s.grade(2, 0);
        assert_eq!((s.reps, s.due), (2, 3 * DAY));
        s.grade(2, 0);
        assert!(s.interval > 3.0 * 2.0 && s.reps == 3);
        // 忘了: 從頭來, 十分鐘後再出現
        s.grade(0, 100);
        assert_eq!((s.reps, s.lapses, s.due), (0, 1, 700));
        // 模糊: 至少隔一天, ease 下降
        let e = s.ease;
        s.grade(1, 0);
        assert!(s.ease < e && s.due == DAY);
        // ease 有下限
        for _ in 0..20 {
            s.grade(0, 0);
        }
        assert!((s.ease - 1.3).abs() < 1e-9);
    }

    #[test]
    fn parses_ai_json() {
        let w = parse_word(&json!({"word": " go ", "ipa": "/ɡoʊ/", "pos": "v.", "meaning": "去", "example": "Let's go.\n", "example_zh": "走吧", "note": ""})).unwrap();
        assert_eq!((w.word.as_str(), w.example.as_str()), ("go", "Let's go."));
        assert!(parse_word(&json!({"error": "不是英文"})).is_err());
        assert!(parse_word(&json!({"word": "x"})).is_err());

        let t = parse_reply(
            &json!({"reply": "Hi!", "zh": "嗨", "words": [{"en": "a", "zh": "一"}, {"en": "", "zh": "x"}]}),
        )
        .unwrap();
        assert_eq!((t.role.as_str(), t.words.len()), ("ai", 1));
        assert!(parse_reply(&json!({})).is_err());

        // ok 但給了 better: 以 ok 為準; 沒有 better 一定算對
        let f = fix(&json!({"ok": true, "better": "x", "note": "也可以說 y"})).unwrap();
        assert!(f.ok && f.better.is_empty() && f.note == "也可以說 y");
        let f = fix(&json!({"ok": false, "better": "", "note": "y"})).unwrap();
        assert!(f.ok);
        let f = fix(&json!({"ok": false, "better": "I went there.", "note": "過去式"})).unwrap();
        assert!(!f.ok && f.better == "I went there.");
        assert!(fix(&Value::Null).is_none());

        let s = parse_summary(
            &json!({"comment": "很好", "mistakes": [{"said": "a", "better": "b"}, {"said": "", "better": "c"}], "phrases": [{"en": "p", "zh": "q"}]}),
        );
        assert_eq!((s.mistakes.len(), s.phrases.len()), (1, 1));
    }

    #[test]
    fn parses_articles() {
        let a = parse_article(&json!({
            "title": "Small Talk at Work", "title_zh": "職場閒聊", "topic": "職場",
            "paras": [{"en": "Hello there.", "zh": "哈囉"}, {"en": ""}],
            "vocab": [{"en": "small talk", "zh": "閒聊"}],
            "questions": [
                {"q": "What?", "options": ["a", "b", "c", "d"], "answer": 2, "explain": "因為"},
                {"q": "Bad index", "options": ["a", "b"], "answer": 5},
                {"q": "No options", "options": [], "answer": 0}
            ]
        }))
        .unwrap();
        assert_eq!((a.paras.len(), a.vocab.len(), a.questions.len()), (1, 1, 1));
        assert_eq!(a.questions[0].answer, 2);
        assert!(parse_article(&json!({"title": "x", "paras": []})).is_err());
    }

    #[test]
    fn word_keys() {
        assert_eq!(key("  Hello! "), "hello");
        assert_eq!(key("\"look forward to\""), "look forward to");
        assert_eq!(clean("a\n\tb   c", 100), "a b c");
        assert_eq!(clean("abcdef", 3), "abc");
    }

    #[test]
    fn transcript_is_trimmed() {
        let turns: Vec<Turn> = (0..40)
            .map(|i| Turn {
                role: if i % 2 == 0 { "ai" } else { "me" }.into(),
                text: format!("t{i}"),
                zh: String::new(),
                words: vec![],
                fix: None,
            })
            .collect();
        let t = transcript(&turns);
        assert_eq!(t.lines().count(), CONTEXT_TURNS);
        assert!(t.starts_with("You: t16") && t.ends_with("Learner: t39"));
    }
}
