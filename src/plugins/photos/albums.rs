//! 自己建的相簿: 名稱 + 照片路徑, 存在 `photo-albums.json`(照片本身不動)。

use std::path::Path;

use serde::{Deserialize, Serialize};

pub const FILE: &str = "photo-albums.json";
const MAX_NAME: usize = 100;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Album {
    pub id: u64,
    pub name: String,
    /// 照片的相對路徑(加入的順序)
    pub paths: Vec<String>,
    pub created: i64,
}

#[derive(Default, Serialize, Deserialize)]
pub struct Albums {
    #[serde(default)]
    pub albums: Vec<Album>,
}

fn clean_name(name: &str) -> Result<String, String> {
    let n = name.trim();
    if n.is_empty() {
        return Err("請輸入相簿名稱".into());
    }
    if n.chars().count() > MAX_NAME {
        return Err(format!("名稱太長(最多 {MAX_NAME} 字)"));
    }
    Ok(n.to_string())
}

impl Albums {
    pub fn load(file: &Path) -> Self {
        std::fs::read_to_string(file).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
    }

    /// 寫到暫存檔再改名, 不會留下寫一半的檔案
    pub fn save(&self, file: &Path) -> Result<(), String> {
        let tmp = file.with_extension("json.tmp");
        let s = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(&tmp, s).map_err(|e| format!("無法儲存相簿: {e}"))?;
        std::fs::rename(&tmp, file).map_err(|e| format!("無法儲存相簿: {e}"))
    }

    fn get(&mut self, id: u64) -> Result<&mut Album, String> {
        self.albums.iter_mut().find(|a| a.id == id).ok_or_else(|| "找不到這個相簿".to_string())
    }

    pub fn create(&mut self, name: &str, paths: &[String], now: i64) -> Result<Album, String> {
        let name = clean_name(name)?;
        let id = self.albums.iter().map(|a| a.id).max().unwrap_or(0) + 1;
        let mut a = Album { id, name, paths: Vec::new(), created: now };
        add_unique(&mut a.paths, paths);
        self.albums.push(a.clone());
        Ok(a)
    }

    /// 加入照片(已經在裡面的不重複加), 回傳新加了幾張
    pub fn add(&mut self, id: u64, paths: &[String]) -> Result<usize, String> {
        let a = self.get(id)?;
        let n = a.paths.len();
        add_unique(&mut a.paths, paths);
        Ok(a.paths.len() - n)
    }

    /// 從相簿拿掉(照片本身不刪), 回傳拿掉幾張
    pub fn remove(&mut self, id: u64, paths: &[String]) -> Result<usize, String> {
        let a = self.get(id)?;
        let n = a.paths.len();
        a.paths.retain(|p| !paths.contains(p));
        Ok(n - a.paths.len())
    }

    pub fn rename(&mut self, id: u64, name: &str) -> Result<(), String> {
        let name = clean_name(name)?;
        self.get(id)?.name = name;
        Ok(())
    }

    pub fn delete(&mut self, id: u64) -> Result<(), String> {
        let n = self.albums.len();
        self.albums.retain(|a| a.id != id);
        if self.albums.len() == n { Err("找不到這個相簿".into()) } else { Ok(()) }
    }

    /// 照片刪掉了: 從所有相簿拿掉, 回傳有沒有變
    pub fn forget(&mut self, paths: &[String]) -> bool {
        let mut changed = false;
        for a in &mut self.albums {
            let n = a.paths.len();
            a.paths.retain(|p| !paths.contains(p));
            changed |= a.paths.len() != n;
        }
        changed
    }
}

fn add_unique(list: &mut Vec<String>, paths: &[String]) {
    for p in paths {
        if !list.contains(p) {
            list.push(p.clone());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn album_ops() {
        let mut s = Albums::default();
        let a = s.create(" 旅行 ", &["a.jpg".into(), "a.jpg".into()], 1).unwrap();
        assert_eq!((a.id, a.name.as_str(), a.paths.len()), (1, "旅行", 1));
        assert!(s.create("  ", &[], 1).is_err());
        let b = s.create("家人", &[], 2).unwrap();
        assert_eq!(b.id, 2);
        assert_eq!(s.add(1, &["a.jpg".into(), "b.jpg".into()]).unwrap(), 1);
        assert_eq!(s.remove(1, &["a.jpg".into()]).unwrap(), 1);
        s.rename(2, "家").unwrap();
        assert!(s.forget(&["b.jpg".into()]));
        assert!(s.albums[0].paths.is_empty());
        s.delete(1).unwrap();
        assert!(s.delete(1).is_err());
        assert_eq!(s.albums.len(), 1);
        assert!(s.add(9, &[]).is_err());
        // 存檔再讀回來
        let f = std::env::temp_dir().join(format!("cng6-albums-{}.json", std::process::id()));
        s.save(&f).unwrap();
        assert_eq!(Albums::load(&f).albums, s.albums);
        let _ = std::fs::remove_file(&f);
    }
}
