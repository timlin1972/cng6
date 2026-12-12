//! Word / Excel / PowerPoint 的預覽: 用 LibreOffice(headless)轉成 PDF, 網頁用 PDF 檢視器看(只能看, 不能改)。
//!
//! - 轉好的 PDF 依「路徑 + 大小 + 修改時間」快取在 `data/office-cache/`(檔案改了就重轉), 最多留 [`KEEP`] 個
//! - 一次只轉一個(LibreOffice 同一個設定檔不能同時開兩個), 用自己的設定檔 `data/office-profile/`
//! - 沒有安裝 LibreOffice 時回傳安裝方法

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const CACHE_DIR: &str = crate::data_path!("office-cache");
const PROFILE_DIR: &str = crate::data_path!("office-profile");
/// 快取最多留幾個 PDF
const KEEP: usize = 200;
/// 轉一個檔案最多等多久(很大的簡報在 Pi 上要一陣子)
const TIMEOUT: Duration = Duration::from_secs(240);

/// 可以預覽的副檔名
pub const EXTS: &[&str] = &["doc", "docx", "odt", "rtf", "xls", "xlsx", "ods", "ppt", "pptx", "odp", "pps", "ppsx"];

pub const INSTALL_HINT: &str = "要先安裝 LibreOffice 才能預覽 Office 檔案: sudo apt install --no-install-recommends libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui fonts-noto-cjk";

pub fn is_office(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(_, e)| EXTS.contains(&e.to_ascii_lowercase().as_str()))
}

fn abs(p: &str) -> PathBuf {
    std::env::current_dir().map(|d| d.join(p)).unwrap_or_else(|_| PathBuf::from(p))
}

/// 快取檔的位置(不一定已經轉好)
pub fn cache_path(src: &Path) -> Result<PathBuf, String> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::metadata(src).map_err(|e| format!("找不到檔案: {e}"))?;
    let key = format!("{}|{}|{}", src.display(), m.len(), m.mtime());
    let hash = ring::digest::digest(&ring::digest::SHA256, key.as_bytes());
    let name: String = hash.as_ref()[..12].iter().map(|b| format!("{b:02x}")).collect();
    Ok(abs(CACHE_DIR).join(format!("{name}.pdf")))
}

/// 轉成 PDF(已經轉過就直接回傳); 會花幾秒到幾分鐘, 要在 blocking thread 呼叫
pub fn to_pdf(src: &Path) -> Result<PathBuf, String> {
    static LOCK: Mutex<()> = Mutex::new(());
    let out = cache_path(src)?;
    if out.is_file() {
        return Ok(out);
    }
    let _g = LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    // 等鎖的時候別人可能已經轉好了
    if out.is_file() {
        return Ok(out);
    }
    let cache = abs(CACHE_DIR);
    std::fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
    // 在自己的暫存資料夾轉(輸出檔名跟原檔一樣, 不會撞到別的)
    let tmp = cache.join(format!(".work-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    let profile = format!("file://{}", abs(PROFILE_DIR).display());
    let child = std::process::Command::new("soffice")
        .arg(format!("-env:UserInstallation={profile}"))
        .args(["--headless", "--norestore", "--nolockcheck", "--nodefault", "--convert-to", "pdf", "--outdir"])
        .arg(&tmp)
        .arg(src)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn();
    let mut child = match child {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let _ = std::fs::remove_dir_all(&tmp);
            return Err(INSTALL_HINT.into());
        }
        Err(e) => {
            let _ = std::fs::remove_dir_all(&tmp);
            return Err(format!("無法執行 LibreOffice: {e}"));
        }
    };
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Ok(st),
            Ok(None) if start.elapsed() > TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                break Err("轉換太久, 放棄了(檔案太大?)".to_string());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(200)),
            Err(e) => break Err(e.to_string()),
        }
    };
    let mut err = String::new();
    if let Some(mut e) = child.stderr.take() {
        use std::io::Read;
        let _ = e.read_to_string(&mut err);
    }
    let made = std::fs::read_dir(&tmp)
        .ok()
        .and_then(|rd| rd.flatten().map(|e| e.path()).find(|p| p.extension().is_some_and(|x| x == "pdf")));
    let r = match (status, made) {
        (Ok(_), Some(pdf)) => std::fs::rename(&pdf, &out).map_err(|e| e.to_string()),
        (Err(e), _) => Err(e),
        (Ok(_), None) => Err(format!(
            "LibreOffice 轉不出來(檔案壞了或有密碼?){}",
            err.lines().next().map(|l| format!(": {l}")).unwrap_or_default()
        )),
    };
    let _ = std::fs::remove_dir_all(&tmp);
    r?;
    prune(&cache);
    Ok(out)
}

/// 快取太多時刪掉最舊的
fn prune(dir: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = rd
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "pdf"))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    if files.len() <= KEEP {
        return;
    }
    files.sort();
    for (_, p) in &files[..files.len() - KEEP] {
        let _ = std::fs::remove_file(p);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn office_names() {
        assert!(is_office("報告.DOCX"));
        assert!(is_office("a.b.xlsx"));
        assert!(is_office("deck.pptx"));
        assert!(!is_office("x.pdf"));
        assert!(!is_office("docx"));
    }

    #[test]
    fn cache_key_follows_content() {
        let dir = std::env::temp_dir().join(format!("cng6-office-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("a.docx");
        std::fs::write(&f, "1").unwrap();
        let a = cache_path(&f).unwrap();
        assert_eq!(a, cache_path(&f).unwrap());
        std::fs::write(&f, "22").unwrap();
        assert_ne!(a, cache_path(&f).unwrap());
        assert!(cache_path(&dir.join("none.docx")).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
