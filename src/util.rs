//! 各個 plugin 共用的小工具: 時間、隨機 id、安全地寫檔

use std::io::Write;
use std::path::{Path, PathBuf};

use serde::Serialize;

/// 現在的 Unix 時間(秒)
pub fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

/// n 個隨機位元組的 16 進位字串(當作 id)
pub fn random_hex(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    let _ = ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// 寫到旁邊的暫存檔(原檔名加 .tmp)
fn tmp_of(path: &Path) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(".tmp");
    PathBuf::from(s)
}

fn write_with(path: &Path, data: &[u8], private: bool) -> Result<(), String> {
    let tmp = tmp_of(path);
    // 上次留下的暫存檔可能權限不對: 先刪掉, 重新建立
    let _ = std::fs::remove_file(&tmp);
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    if private {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let _ = private;
    let result = opts.open(&tmp).and_then(|mut f| f.write_all(data)).and_then(|()| std::fs::rename(&tmp, path));
    result.map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("無法寫入 {}: {e}", path.display())
    })
}

/// 安全地寫檔: 先寫暫存檔再改名, 寫到一半當機也不會留下壞掉的檔案
pub fn write_atomic(path: &Path, data: &[u8]) -> Result<(), String> {
    write_with(path, data, false)
}

/// 同 [`write_atomic`], 但只有自己能讀(權限 600; 帳號密碼、金鑰、個人財務)
pub fn write_private(path: &Path, data: &[u8]) -> Result<(), String> {
    write_with(path, data, true)
}

/// 存成好讀的 JSON(安全地寫檔)
pub fn save_json<T: Serialize + ?Sized>(path: &Path, value: &T) -> Result<(), String> {
    write_atomic(path, &serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?)
}

/// 存成好讀的 JSON, 只有自己能讀
pub fn save_json_private<T: Serialize + ?Sized>(path: &Path, value: &T) -> Result<(), String> {
    write_private(path, &serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_atomically_and_privately() {
        let dir = std::env::temp_dir().join(format!("cng6-util-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("a.json");
        save_json(&f, &vec![1, 2]).unwrap();
        assert_eq!(serde_json::from_slice::<Vec<i32>>(&std::fs::read(&f).unwrap()).unwrap(), vec![1, 2]);
        assert!(!dir.join("a.json.tmp").exists());
        let p = dir.join("secret.json");
        save_json_private(&p, &"x").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert!(write_atomic(&dir.join("no/such/dir/x"), b"x").is_err());
        assert_eq!(random_hex(8).len(), 16);
        assert_ne!(random_hex(8), random_hex(8));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
