//! 看起來重複的照片: 每張照片算一個 64 位元的「長相」(dHash: 縮成 9×8 灰階, 比較左右相鄰的亮暗),
//! 差不到 [`MAX_DIST`] 個位元的放在同一組, 讓使用者挑要留下哪一張。
//!
//! 存在 `photo-dups.json`: 每張照片的 dHash(依修改時間、大小快取)、解析度、內容的 SHA-256(同大小的才算),
//! 以及按過「不是重複」的組(之後同樣這幾張不再出現; 有新的相似照片加進來才會再出現)。
//! 影片不比。

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};

pub const FILE: &str = crate::data_path!("photo-dups.json");
/// 兩張照片的 dHash 差幾個位元以內算「看起來一樣」(64 位元; 同一張再壓縮、縮小約 0~3, 連拍約 2~8)
pub const MAX_DIST: u32 = 6;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Entry {
    pub mtime: i64,
    pub size: u64,
    /// None: 讀不了(壞檔、不支援), 不再試, 檔案改了才重算
    pub hash: Option<u64>,
    /// 寬 × 高(要顯示時才查)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dim: Option<[u32; 2]>,
    /// 內容的 SHA-256 前 16 個字(同組裡有一樣大小的才算)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Index {
    #[serde(default)]
    pub items: HashMap<String, Entry>,
    /// 按過「不是重複」的組(排序過的路徑)
    #[serde(default)]
    pub ignored: Vec<Vec<String>>,
}

impl Index {
    pub fn load(file: &Path) -> Self {
        std::fs::read_to_string(file).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
    }

    pub fn save(&self, file: &Path) -> Result<(), String> {
        crate::util::save_json(file, self)
    }

    /// 還沒算過(或檔案改過)的
    pub fn fresh(&self, path: &str, mtime: i64, size: u64) -> Option<&Entry> {
        self.items.get(path).filter(|e| e.mtime == mtime && e.size == size)
    }

    /// 記住「這幾張不是重複」
    pub fn ignore(&mut self, paths: &[String]) {
        let mut v: Vec<String> = paths.to_vec();
        v.sort();
        v.dedup();
        if v.len() < 2 || self.is_ignored(&v) {
            return;
        }
        // 被新的這組包含的舊記錄不用留
        let set: HashSet<&String> = v.iter().collect();
        self.ignored.retain(|g| !g.iter().all(|p| set.contains(p)));
        self.ignored.push(v);
    }

    /// 這組的每一張都在同一個「不是重複」的記錄裡
    pub fn is_ignored(&self, paths: &[String]) -> bool {
        self.ignored.iter().any(|g| paths.iter().all(|p| g.binary_search(p).is_ok()))
    }

    /// 刪掉的照片: 拿掉它的資料(「不是重複」的記錄也拿掉這張)
    pub fn forget(&mut self, paths: &[String]) {
        for p in paths {
            self.items.remove(p);
        }
        let gone: HashSet<&String> = paths.iter().collect();
        for g in &mut self.ignored {
            g.retain(|p| !gone.contains(p));
        }
        self.ignored.retain(|g| g.len() >= 2);
    }
}

/// 9×8 灰階(一列 9 個)→ dHash: 每列左邊比右邊亮就是 1
pub fn dhash(gray: &[u8]) -> Option<u64> {
    if gray.len() != 72 {
        return None;
    }
    let mut h = 0u64;
    for y in 0..8 {
        for x in 0..8 {
            h <<= 1;
            if gray[y * 9 + x] > gray[y * 9 + x + 1] {
                h |= 1;
            }
        }
    }
    Some(h)
}

/// 用 ffmpeg 把圖縮成 9×8 灰階算 dHash(用已經有的小縮圖, 比讀原檔快很多)
pub fn hash_file(img: &Path) -> Result<u64, String> {
    let o = std::process::Command::new("ffmpeg")
        .args(["-v", "error", "-nostdin", "-i"])
        .arg(img)
        .args(["-vf", "scale=9:8:flags=area,format=gray", "-frames:v", "1", "-f", "rawvideo", "-"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .output()
        .map_err(|e| format!("無法執行 ffmpeg: {e}"))?;
    if !o.status.success() {
        return Err(String::from_utf8_lossy(&o.stderr).trim().to_string());
    }
    dhash(&o.stdout).ok_or_else(|| format!("ffmpeg 輸出 {} bytes", o.stdout.len()))
}

/// 原檔的寬高(EXIF 轉向之後的不管, 只拿來比大小)
pub fn dimensions(file: &Path) -> Option<[u32; 2]> {
    let o = std::process::Command::new("ffprobe")
        .args(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x"])
        .arg(file)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    // HEIC 會列出好幾個圖塊, 取最大的
    String::from_utf8_lossy(&o.stdout)
        .lines()
        .filter_map(|l| {
            let (w, h) = l.trim().split_once('x')?;
            Some([w.parse().ok()?, h.parse().ok()?])
        })
        .max_by_key(|[w, h]: &[u32; 2]| u64::from(*w) * u64::from(*h))
}

/// 檔案內容的 SHA-256(前 16 個字)
pub fn sha_file(file: &Path) -> Option<String> {
    use std::io::Read;
    let mut f = std::fs::File::open(file).ok()?;
    let mut ctx = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buf = vec![0u8; 1 << 16];
    loop {
        let n = f.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        ctx.update(&buf[..n]);
    }
    Some(ctx.finish().as_ref()[..8].iter().map(|b| format!("{b:02x}")).collect())
}

/// 分組: 差不到 max 個位元的連在一起(A 像 B、B 像 C 就三張一組)。回傳每組的索引(照輸入的順序), 只有一張的不算
pub fn groups(hashes: &[u64], max: u32) -> Vec<Vec<usize>> {
    let n = hashes.len();
    let mut parent: Vec<usize> = (0..n).collect();
    fn find(p: &mut [usize], mut i: usize) -> usize {
        while p[i] != i {
            p[i] = p[p[i]];
            i = p[i];
        }
        i
    }
    for i in 0..n {
        for j in i + 1..n {
            if (hashes[i] ^ hashes[j]).count_ones() <= max {
                let (a, b) = (find(&mut parent, i), find(&mut parent, j));
                if a != b {
                    parent[a.max(b)] = a.min(b);
                }
            }
        }
    }
    let mut by: HashMap<usize, Vec<usize>> = HashMap::new();
    for i in 0..n {
        let r = find(&mut parent, i);
        by.entry(r).or_default().push(i);
    }
    let mut out: Vec<Vec<usize>> = by.into_values().filter(|g| g.len() > 1).collect();
    out.sort_by_key(|g| g[0]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dhash_bits() {
        // 每列由亮到暗: 全部是 1
        let gray: Vec<u8> = (0..8).flat_map(|_| (0..9).map(|x| 200 - x * 10)).collect();
        assert_eq!(dhash(&gray), Some(u64::MAX));
        // 一樣亮: 0
        assert_eq!(dhash(&[7; 72]), Some(0));
        assert_eq!(dhash(&[0; 71]), None);
    }

    #[test]
    fn groups_chain_and_skip_singles() {
        let a = 0u64;
        let b = 0b111; // 跟 a 差 3
        let c = 0b111_111; // 跟 b 差 3, 跟 a 差 6
        let d = 0b111_111_111; // 跟 c 差 3, 跟 a 差 9
        let far = u64::MAX;
        assert_eq!(groups(&[a, far, b], 3), vec![vec![0, 2]]);
        assert_eq!(groups(&[a, b, c, d, far], 3), vec![vec![0, 1, 2, 3]]);
        assert_eq!(groups(&[a, far], 6), Vec::<Vec<usize>>::new());
    }

    #[test]
    fn ignore_and_forget() {
        let s = |v: &[&str]| v.iter().map(|x| (*x).to_string()).collect::<Vec<_>>();
        let mut ix = Index::default();
        ix.ignore(&s(&["b", "a"]));
        assert!(ix.is_ignored(&s(&["a", "b"])));
        // 多了一張新的: 要再問
        assert!(!ix.is_ignored(&s(&["a", "b", "c"])));
        ix.ignore(&s(&["a", "b", "c"]));
        assert_eq!(ix.ignored, vec![s(&["a", "b", "c"])]);
        assert!(ix.is_ignored(&s(&["c", "a"])));
        ix.forget(&s(&["a", "b"]));
        assert!(ix.ignored.is_empty());
        // 一張不算
        ix.ignore(&s(&["a"]));
        assert!(ix.ignored.is_empty());
    }
}
