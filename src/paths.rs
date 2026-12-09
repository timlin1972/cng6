//! 檔案放在哪裡(都是相對於執行目錄)
//!
//! - `data/`: 程式自己產生、維護的資料(設定以外): 記錄、快取、金鑰、憑證
//! - `library/`: 使用者自己的內容(音樂、照片、電子書、桌布、筆記、互傳的檔案), 各自可以用 `*.dir` 設定改到別處
//! - 根目錄只留程式碼、`settings.conf`(設定)與 `startup.cng`(啟動 script)
//!
//! 舊版把這些都放在根目錄: 啟動時 [`migrate`] 會自動搬過來(同一個磁碟, 只是改名)。

use std::path::Path;

pub const DATA_DIR: &str = "data";
pub const LIBRARY_DIR: &str = "library";

/// `data/` 底下的檔案(編譯時就接好, 可以用在 const)
#[macro_export]
macro_rules! data_path {
    ($name:literal) => {
        concat!("data/", $name)
    };
}

/// `library/` 底下的資料夾(使用者的內容)
#[macro_export]
macro_rules! library_path {
    ($name:literal) => {
        concat!("library/", $name)
    };
}

/// 舊版放在根目錄、現在放在 `data/` 的檔案與資料夾
const OLD_DATA: &[&str] = &[
    "ai-chats.json",
    "ai-key",
    "ai-tasks.json",
    "assets.json",
    "assets-fx.json",
    "assets-fx-history.json",
    "assets-icons",
    "assets-stock.json",
    "assets-stock-history.json",
    "calendar.json",
    "calendar-subs.json",
    "calendar-cache",
    "calendar-reminded.json",
    "cli_history.txt",
    "cluster-sync.json",
    "invoices.json",
    "mail-accounts.json",
    "mail-trusted.json",
    "mail-pdf-passwords.json",
    "music-plays.json",
    "music-lyrics-miss.json",
    "oldplaces.json",
    "photo-ai.json",
    "photo-albums.json",
    "photo-memories.txt",
    "photo-thumbs",
    "todos.json",
    "todo-reminded.json",
    "web-push.json",
    "web_cert.pem",
    "web_key.pem",
];

/// 舊版放在根目錄、現在放在 `library/` 的資料夾, 與它的設定(設定改過就不動)
const OLD_LIBRARY: &[(&str, &str)] = &[
    ("music", "music.dir"),
    ("photos", "photos.dir"),
    ("books", "books.dir"),
    ("wallpapers", "wallpaper.dir"),
    ("notebook", "notes.dir"),
    ("drop", "drop.dir"),
];

/// 搬到 `data/` 的憑證(Tailscale 的 xxx.ts.net.crt / .key), 設定 web.cert / web.key 也要跟著改
const CERT_SETTINGS: &[&str] = &["web.cert", "web.key"];

/// 搬一個檔案或資料夾; 新位置已經有東西就不動(回傳 None)
fn move_one(from: &Path, to: &Path) -> Option<Result<(), String>> {
    if !from.exists() || to.exists() {
        return None;
    }
    if let Some(parent) = to.parent()
        && let Err(e) = std::fs::create_dir_all(parent)
    {
        return Some(Err(format!("無法建立 {}: {e}", parent.display())));
    }
    Some(std::fs::rename(from, to).map_err(|e| format!("無法把 {} 搬到 {}: {e}", from.display(), to.display())))
}

/// 設定檔裡某個 key 的值(沒寫或被註解掉就是 None)
fn setting(conf: &str, key: &str) -> Option<String> {
    conf.lines().find_map(|l| {
        let (k, v) = l.split_once('=')?;
        (k.trim() == key && !l.trim_start().starts_with('#')).then(|| v.trim().to_string())
    })
}

/// 把設定檔裡某個 key 的值換掉(保留其他內容)
fn replace_setting(conf: &str, key: &str, value: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    for l in conf.lines() {
        match l.split_once('=') {
            Some((k, _)) if k.trim() == key && !l.trim_start().starts_with('#') => {
                out.push(format!("{} = {value}", k.trim()));
            }
            _ => out.push(l.to_string()),
        }
    }
    let mut s = out.join("\n");
    if conf.ends_with('\n') {
        s.push('\n');
    }
    s
}

/// 舊版的檔案搬到新的位置; 在讀設定、建立 plugin 之前呼叫。回傳要顯示的訊息 (是不是警告, 內容)
pub fn migrate(root: &Path, settings_file: &Path) -> Vec<(bool, String)> {
    let mut msgs = Vec::new();
    let data = root.join(DATA_DIR);
    let library = root.join(LIBRARY_DIR);
    let _ = std::fs::create_dir_all(&data);
    let mut moved: Vec<String> = Vec::new();
    let mut note = |r: Option<Result<(), String>>, name: &str, moved: &mut Vec<String>| match r {
        Some(Ok(())) => moved.push(name.to_string()),
        Some(Err(e)) => msgs.push((true, e)),
        None => {}
    };
    for name in OLD_DATA {
        note(move_one(&root.join(name), &data.join(name)), name, &mut moved);
    }
    // 自動續約的 Tailscale 憑證(名稱是這台機器的網域)
    if let Ok(rd) = std::fs::read_dir(root) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if name.ends_with(".ts.net.crt") || name.ends_with(".ts.net.key") {
                note(move_one(&e.path(), &data.join(&name)), &name, &mut moved);
            }
        }
    }
    let mut conf = std::fs::read_to_string(settings_file).unwrap_or_default();
    let before = conf.clone();
    // 設定指到根目錄的檔名, 但檔案現在在 data/(這次搬的, 或 utils/tls-renew.sh 已經寫到 data/)
    for key in CERT_SETTINGS {
        if let Some(v) = setting(&conf, key)
            && !v.is_empty()
            && !v.contains('/')
            && !root.join(&v).exists()
            && data.join(&v).exists()
        {
            conf = replace_setting(&conf, key, &format!("{DATA_DIR}/{v}"));
        }
    }
    for (name, key) in OLD_LIBRARY {
        // 設定改到別的地方: 那是使用者自己選的, 不動
        let set = setting(&conf, key);
        if set.as_deref().is_some_and(|v| v != *name) {
            continue;
        }
        let r = move_one(&root.join(name), &library.join(name));
        if matches!(r, Some(Ok(()))) && set.is_some() {
            conf = replace_setting(&conf, key, &format!("{LIBRARY_DIR}/{name}"));
        }
        note(r, &format!("{name}/"), &mut moved);
    }
    if conf != before
        && let Err(e) = std::fs::write(settings_file, &conf)
    {
        msgs.push((true, format!("無法更新 {}: {e}", settings_file.display())));
    }
    if !moved.is_empty() {
        msgs.push((false, format!("檔案整理: {} 已搬到 {DATA_DIR}/ 或 {LIBRARY_DIR}/", moved.join("、"))));
    }
    msgs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macros() {
        const F: &str = data_path!("assets.json");
        assert_eq!(F, "data/assets.json");
        assert_eq!(library_path!("music"), "library/music");
    }

    #[test]
    fn migrates_old_layout() {
        let root = std::env::temp_dir().join(format!("cng6-paths-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("music/a")).unwrap();
        std::fs::create_dir_all(root.join("photos")).unwrap();
        std::fs::create_dir_all(root.join("my-books")).unwrap();
        std::fs::create_dir_all(root.join("books")).unwrap();
        std::fs::write(root.join("assets.json"), "{}").unwrap();
        std::fs::write(root.join("pi.x.ts.net.crt"), "c").unwrap();
        std::fs::write(root.join("pi.x.ts.net.key"), "k").unwrap();
        // data/ 已經有的不覆蓋
        std::fs::create_dir_all(root.join("data")).unwrap();
        std::fs::write(root.join("todos.json"), "old").unwrap();
        std::fs::write(root.join("data/todos.json"), "new").unwrap();
        let conf = root.join("settings.conf");
        std::fs::write(&conf, "# music.dir = music\nphotos.dir = photos\nbooks.dir = my-books\nweb.cert = pi.x.ts.net.crt\nweb.key = pi.x.ts.net.key\n").unwrap();

        let msgs = migrate(&root, &conf);
        assert!(msgs.iter().all(|(warn, _)| !warn), "{msgs:?}");
        assert!(root.join("data/assets.json").exists() && !root.join("assets.json").exists());
        assert!(root.join("data/pi.x.ts.net.crt").exists());
        assert_eq!(std::fs::read_to_string(root.join("data/todos.json")).unwrap(), "new");
        assert!(root.join("todos.json").exists());
        assert!(root.join("library/music/a").is_dir());
        assert!(root.join("library/photos").is_dir());
        // 設定指到別的資料夾: 不動
        assert!(root.join("books").is_dir() && root.join("my-books").is_dir());
        let c = std::fs::read_to_string(&conf).unwrap();
        assert!(c.contains("photos.dir = library/photos"));
        assert!(c.contains("# music.dir = music"));
        assert!(c.contains("books.dir = my-books"));
        assert!(c.contains("web.cert = data/pi.x.ts.net.crt") && c.contains("web.key = data/pi.x.ts.net.key"));
        // 再跑一次: 沒有東西要搬
        assert!(migrate(&root, &conf).is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }
}
