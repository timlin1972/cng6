//! 檔案放在哪裡(都是相對於執行目錄)
//!
//! - `data/`: 程式自己產生、維護的資料(設定以外): 記錄、快取、金鑰、憑證
//! - `library/`: 使用者自己的內容(音樂、照片、電子書、桌布、筆記、互傳的檔案), 各自可以用 `*.dir` 設定改到別處
//! - 根目錄只留程式碼、`settings.conf`(設定)與 `startup.cng`(啟動 script)

pub const DATA_DIR: &str = "data";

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

#[cfg(test)]
mod tests {
    #[test]
    fn macros() {
        const F: &str = data_path!("assets.json");
        assert_eq!(F, "data/assets.json");
        assert_eq!(library_path!("music"), "library/music");
    }
}
