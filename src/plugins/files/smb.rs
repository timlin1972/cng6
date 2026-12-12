//! 網路磁碟(Samba / Windows 共用資料夾): 用 `mount -t cifs` 掛到 `data/mnt/smb-<id>`,
//! 掛上之後就是檔案 App 的一個根目錄(複製、搬移、預覽、刪除都跟本機一樣)。
//!
//! - 連線設定存在 `files-smb.json`(權限 600, 有密碼)
//! - 掛載要 root: 用 `sudo -n`(這台的帳號要能免密碼 sudo)
//! - 帳號密碼寫到暫存的 credentials 檔(600)給 mount.cifs 讀, 掛完就刪, 不會出現在指令列
//! - 程式啟動時把設定裡的都掛上(已經掛著的不動); 沒連上的根目錄不能讀寫(避免寫到本機的空資料夾)
//! - 只填主機(例如 `\\192.168.68.58`)= 整台主機: 不掛載, 打開時列出它的分享, 點分享再掛上那個分享
//!   (用主機的帳號密碼, 存成一個一般的網路磁碟)

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::fsops::Root;

pub const FILE: &str = crate::data_path!("files-smb.json");
const MNT_DIR: &str = crate::data_path!("mnt");
/// 掛載最多等多久(主機不在時 mount 會等很久)
const MOUNT_TIMEOUT: Duration = Duration::from_secs(25);

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Conn {
    pub id: u64,
    /// 顯示的名稱
    pub name: String,
    /// 主機名稱或 IP(例如 nas.local、192.168.1.10)
    pub host: String,
    /// 分享名稱(可以帶子資料夾: share/photos)
    pub share: String,
    /// 空白: 訪客
    #[serde(default)]
    pub user: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub domain: String,
}

impl Conn {
    /// 整台主機(沒有分享名稱): 不掛載, 用來列出分享
    pub fn is_host(&self) -> bool {
        self.share.is_empty()
    }
}

/// 給網頁看的(沒有密碼)
#[derive(Debug, Clone, Serialize)]
pub struct ConnView {
    pub id: u64,
    pub name: String,
    pub host: String,
    pub share: String,
    pub user: String,
    pub domain: String,
    pub has_password: bool,
    pub mounted: bool,
    /// 整台主機(列出分享用)
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub host_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct Saved {
    #[serde(default)]
    conns: Vec<Conn>,
}

struct Inner {
    conns: RwLock<Vec<Conn>>,
    /// 上次連線失敗的原因
    errors: Mutex<HashMap<u64, String>>,
    /// 一次只做一個掛載 / 卸載
    busy: Mutex<()>,
    file: PathBuf,
    mnt: PathBuf,
}

#[derive(Clone)]
pub struct Smb(Arc<Inner>);

/// 主機: 英數字、. - _ :(IPv6)與 [ ], 不能用 - 開頭
fn check_host(h: &str) -> Result<(), String> {
    let ok = !h.is_empty()
        && !h.starts_with('-')
        && h.len() <= 253
        && h.chars().all(|c| c.is_ascii_alphanumeric() || ".-_:[]".contains(c));
    if ok { Ok(()) } else { Err("主機名稱不對(例如 nas.local 或 192.168.1.10)".into()) }
}

/// 分享名稱: 前後的 / \ 拿掉, 中間的 \ 換成 /
fn clean_share(s: &str) -> Result<String, String> {
    let s = s.trim().replace('\\', "/");
    let s = s.trim_matches('/').to_string();
    if s.is_empty() {
        return Err("請輸入分享名稱".into());
    }
    if s.chars().any(char::is_control) || s.split('/').any(|p| p.is_empty() || p == "." || p == "..") {
        return Err("分享名稱不對".into());
    }
    Ok(s)
}

/// 帳號、密碼、網域會寫進 credentials 檔(一行一個), 不能有換行
fn check_line(what: &str, s: &str) -> Result<(), String> {
    if s.contains(['\n', '\r', '\0']) { Err(format!("{what}不能有換行")) } else { Ok(()) }
}

/// 檢查並整理使用者填的連線資料
pub fn clean(mut c: Conn) -> Result<Conn, String> {
    c.host = c.host.trim().trim_start_matches(['/', '\\']).trim_end_matches(['/', '\\']).to_string();
    // 整個 UNC 路徑貼在主機欄: //nas/share/子資料夾 或 smb://nas/share
    if let Some(rest) = c.host.strip_prefix("smb://").map(str::to_string) {
        c.host = rest;
    }
    let h = c.host.replace('\\', "/");
    if let Some((host, share)) = h.split_once('/') {
        if c.share.trim().is_empty() {
            c.share = share.to_string();
        }
        c.host = host.to_string();
    }
    check_host(&c.host)?;
    // 沒有分享名稱: 整台主機
    c.share = if c.share.trim().trim_matches(['/', '\\']).is_empty() { String::new() } else { clean_share(&c.share)? };
    c.user = c.user.trim().to_string();
    c.domain = c.domain.trim().to_string();
    check_line("帳號", &c.user)?;
    check_line("密碼", &c.password)?;
    check_line("網域", &c.domain)?;
    c.name = c.name.trim().to_string();
    if c.name.is_empty() {
        c.name = if c.is_host() {
            c.host.clone()
        } else {
            format!("{} ({})", c.share.rsplit('/').next().unwrap_or(&c.share), c.host)
        };
    }
    if c.name.chars().count() > 60 {
        return Err("名稱太長".into());
    }
    Ok(c)
}

/// /proc/mounts 裡的路徑: 空白等字元寫成 \040
fn unescape_mount(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\'
            && i + 3 < b.len()
            && let Ok(v) = u8::from_str_radix(&s[i + 1..i + 4], 8)
        {
            out.push(v);
            i += 4;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 這個資料夾現在有沒有掛著東西
pub fn is_mounted(p: &Path) -> bool {
    let Ok(m) = std::fs::read_to_string("/proc/mounts") else { return false };
    let p = p.to_string_lossy();
    m.lines().any(|l| l.split(' ').nth(1).is_some_and(|x| unescape_mount(x) == p))
}

/// mount.cifs 的錯誤 → 看得懂的說明
fn explain(stderr: &str) -> String {
    // 只留第一行(後面是「請看 man mount.cifs」)
    let s = stderr.trim().lines().next().unwrap_or("").trim();
    let code = s.split("mount error(").nth(1).and_then(|r| r.split(')').next()).and_then(|n| n.parse::<i32>().ok());
    let hint = match code {
        Some(13) => "帳號或密碼不對, 或這個帳號不能用這個分享",
        Some(2) => "找不到這個分享(名稱打錯?)",
        Some(6 | 112 | 113 | 115 | 101) => "連不到主機(關機了? 不在同一個網路? 主機名稱打錯?)",
        Some(111) => "主機沒有開 Samba(檔案分享)",
        Some(95) => "主機的 SMB 版本不支援(很舊的 NAS 要開 SMB2 以上)",
        Some(5 | 22) => "主機拒絕連線(檢查帳號、網域與分享名稱)",
        _ if s.contains("could not resolve address") || s.contains("resolve") => "找不到這個主機名稱(試試用 IP)",
        _ if s.contains("sudo") => "這台的帳號不能免密碼 sudo, 無法掛載網路磁碟",
        _ => "",
    };
    match (hint.is_empty(), s.is_empty()) {
        (true, true) => "無法連線".into(),
        (true, false) => s.to_string(),
        (false, true) => hint.into(),
        (false, false) => format!("{hint}({s})"),
    }
}

/// 執行指令, 最多等 `limit`, 回傳 (成功, stderr)
fn run_with_timeout(cmd: &mut std::process::Command, limit: Duration) -> Result<(bool, String), String> {
    use std::io::Read;
    let mut child = cmd
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("無法執行: {e}"))?;
    let start = Instant::now();
    loop {
        if let Some(st) = child.try_wait().map_err(|e| e.to_string())? {
            let mut err = String::new();
            if let Some(mut e) = child.stderr.take() {
                let _ = e.read_to_string(&mut err);
            }
            return Ok((st.success(), err));
        }
        if start.elapsed() > limit {
            let _ = child.kill();
            let _ = child.wait();
            return Err("連線逾時(主機沒有回應)".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn abs(p: &str) -> PathBuf {
    std::env::current_dir().map(|d| d.join(p)).unwrap_or_else(|_| PathBuf::from(p))
}

impl Smb {
    pub fn new() -> Self {
        Self::with_paths(abs(FILE), abs(MNT_DIR))
    }

    pub fn with_paths(file: PathBuf, mnt: PathBuf) -> Self {
        let saved: Saved =
            std::fs::read_to_string(&file).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        Self(Arc::new(Inner {
            conns: RwLock::new(saved.conns),
            errors: Mutex::new(HashMap::new()),
            busy: Mutex::new(()),
            file,
            mnt,
        }))
    }

    fn save(&self, conns: &[Conn]) -> Result<(), String> {
        #[derive(Serialize)]
        struct S<'a> {
            conns: &'a [Conn],
        }
        crate::util::save_json_private(&self.0.file, &S { conns })
    }

    pub fn mount_point(&self, id: u64) -> PathBuf {
        self.0.mnt.join(format!("smb-{id}"))
    }

    fn get(&self, id: u64) -> Result<Conn, String> {
        self.0.conns.read().unwrap().iter().find(|c| c.id == id).cloned().ok_or_else(|| "找不到這個網路磁碟".into())
    }

    /// 網路磁碟的根目錄(設定的順序, 整台主機的不算), 有沒有連上, id
    pub fn roots(&self) -> Vec<(Root, bool, u64)> {
        self.0
            .conns
            .read()
            .unwrap()
            .iter()
            .filter(|c| !c.is_host())
            .map(|c| {
                let path = self.mount_point(c.id);
                let on = is_mounted(&path);
                (Root { name: c.name.clone(), path }, on, c.id)
            })
            .collect()
    }

    pub fn view(&self) -> Vec<ConnView> {
        let errors = self.0.errors.lock().unwrap().clone();
        self.0
            .conns
            .read()
            .unwrap()
            .iter()
            .map(|c| ConnView {
                id: c.id,
                name: c.name.clone(),
                host: c.host.clone(),
                share: c.share.clone(),
                user: c.user.clone(),
                domain: c.domain.clone(),
                has_password: !c.password.is_empty(),
                mounted: !c.is_host() && is_mounted(&self.mount_point(c.id)),
                host_only: c.is_host(),
                error: errors.get(&c.id).cloned(),
            })
            .collect()
    }

    /// 掛到 `dir`(已經掛著就算成功)
    fn mount_to(c: &Conn, dir: &Path) -> Result<(), String> {
        if is_mounted(dir) {
            return Ok(());
        }
        std::fs::create_dir_all(dir).map_err(|e| format!("無法建立 {}: {e}", dir.display()))?;
        // uid/gid: 掛上來的檔案屬於執行 cng6 的帳號
        let (uid, gid) = unsafe { (libc::getuid(), libc::getgid()) };
        let mut opts = format!("uid={uid},gid={gid},iocharset=utf8,file_mode=0664,dir_mode=0775,soft,nobrl");
        let cred = dir.with_file_name(format!(".{}.cred", dir.file_name().unwrap_or_default().to_string_lossy()));
        if c.user.is_empty() {
            opts.push_str(",guest");
        } else {
            let mut s = format!("username={}\npassword={}\n", c.user, c.password);
            if !c.domain.is_empty() {
                s.push_str(&format!("domain={}\n", c.domain));
            }
            crate::util::write_private(&cred, s.as_bytes())?;
            opts.push_str(&format!(",credentials={}", cred.display()));
        }
        let unc = format!("//{}/{}", c.host, c.share);
        let r = run_with_timeout(
            std::process::Command::new("sudo").args(["-n", "mount", "-t", "cifs", "-o", &opts, &unc]).arg(dir),
            MOUNT_TIMEOUT,
        );
        let _ = std::fs::remove_file(&cred);
        match r? {
            (true, _) if is_mounted(dir) => Ok(()),
            (true, _) => Err("掛載後找不到(請再試一次)".into()),
            (false, err) => Err(explain(&err)),
        }
    }

    fn umount(dir: &Path) -> Result<(), String> {
        if !is_mounted(dir) {
            return Ok(());
        }
        // -l: 有人正在用也先拿掉(不會卡住)
        match run_with_timeout(std::process::Command::new("sudo").args(["-n", "umount", "-l"]).arg(dir), MOUNT_TIMEOUT)?
        {
            (true, _) => Ok(()),
            (false, err) => Err(format!("無法中斷連線: {}", err.trim())),
        }
    }

    /// 連線(掛載)
    pub fn connect(&self, id: u64) -> Result<(), String> {
        let c = self.get(id)?;
        if c.is_host() {
            return Ok(());
        }
        let _g = self.0.busy.lock().unwrap();
        let r = Self::mount_to(&c, &self.mount_point(id));
        let mut errors = self.0.errors.lock().unwrap();
        match &r {
            Ok(()) => errors.remove(&id),
            Err(e) => errors.insert(id, e.clone()),
        };
        r
    }

    pub fn disconnect(&self, id: u64) -> Result<(), String> {
        self.get(id)?;
        let _g = self.0.busy.lock().unwrap();
        self.0.errors.lock().unwrap().remove(&id);
        Self::umount(&self.mount_point(id))
    }

    /// 新增: 先試著掛上, 成功才存。回傳 id
    pub fn add(&self, c: Conn) -> Result<u64, String> {
        let mut c = clean(c)?;
        let id = {
            let conns = self.0.conns.read().unwrap();
            conns.iter().map(|c| c.id).max().unwrap_or(0) + 1
        };
        c.id = id;
        if c.is_host() {
            // 整台主機: 列得出分享才存
            list_shares(&c)?;
        } else {
            let _g = self.0.busy.lock().unwrap();
            let dir = self.mount_point(id);
            if let Err(e) = Self::mount_to(&c, &dir) {
                let _ = std::fs::remove_dir(&dir);
                return Err(e);
            }
        }
        let mut conns = self.0.conns.write().unwrap();
        conns.push(c);
        self.save(&conns)?;
        Ok(id)
    }

    /// 修改(密碼留空 = 不變): 重新掛載, 成功才存
    pub fn update(&self, id: u64, c: Conn) -> Result<(), String> {
        let old = self.get(id)?;
        let mut c = Conn { id, ..c };
        if c.password.is_empty() && c.user.trim() == old.user {
            c.password = old.password.clone();
        }
        let c = clean(c)?;
        if c.is_host() != old.is_host() {
            return Err(if old.is_host() {
                "這是整台主機, 不能改成一個分享(請另外新增)"
            } else {
                "要填分享名稱"
            }
            .into());
        }
        if c.is_host() {
            list_shares(&c)?;
        } else {
            let _g = self.0.busy.lock().unwrap();
            let dir = self.mount_point(id);
            let same = Conn { name: c.name.clone(), ..old.clone() } == c;
            if !same || !is_mounted(&dir) {
                Self::umount(&dir)?;
                if let Err(e) = Self::mount_to(&c, &dir) {
                    // 新的設定連不上: 掛回原本的
                    let _ = Self::mount_to(&old, &dir);
                    return Err(e);
                }
            }
        }
        self.0.errors.lock().unwrap().remove(&id);
        let mut conns = self.0.conns.write().unwrap();
        if let Some(x) = conns.iter_mut().find(|x| x.id == id) {
            *x = c;
        }
        self.save(&conns)
    }

    /// 移除: 中斷連線, 刪掉設定(網路上的檔案不動)
    pub fn remove(&self, id: u64) -> Result<(), String> {
        self.get(id)?;
        {
            let _g = self.0.busy.lock().unwrap();
            let dir = self.mount_point(id);
            Self::umount(&dir)?;
            let _ = std::fs::remove_dir(&dir);
        }
        self.0.errors.lock().unwrap().remove(&id);
        let mut conns = self.0.conns.write().unwrap();
        conns.retain(|c| c.id != id);
        self.save(&conns)
    }

    /// 整台主機上的分享, 與已經存成網路磁碟的那個(同主機、同分享、同帳號)
    pub fn host_shares(&self, id: u64) -> Result<Vec<(String, Option<u64>)>, String> {
        let h = self.get(id)?;
        let shares = list_shares(&h)?;
        let conns = self.0.conns.read().unwrap();
        Ok(shares
            .into_iter()
            .map(|s| {
                let known = conns.iter().find(|c| c.host == h.host && c.share == s && c.user == h.user).map(|c| c.id);
                (s, known)
            })
            .collect())
    }

    /// 打開整台主機上的一個分享: 已經有就連上, 沒有就用主機的帳號密碼新增。回傳那個網路磁碟的 id
    pub fn open_share(&self, id: u64, share: &str) -> Result<u64, String> {
        let h = self.get(id)?;
        if !h.is_host() {
            return Err("這不是整台主機".into());
        }
        let share = clean_share(share)?;
        let known = self
            .0
            .conns
            .read()
            .unwrap()
            .iter()
            .find(|c| c.host == h.host && c.share == share && c.user == h.user)
            .map(|c| c.id);
        if let Some(k) = known {
            self.connect(k)?;
            return Ok(k);
        }
        self.add(Conn { id: 0, name: String::new(), share, ..h })
    }

    /// 程式啟動時: 把設定裡的都掛上(背景, 主機不在不會卡住)
    pub fn start(&self) {
        if self.0.conns.read().unwrap().is_empty() {
            return;
        }
        let me = self.clone();
        std::thread::spawn(move || {
            let ids: Vec<u64> = me.0.conns.read().unwrap().iter().map(|c| c.id).collect();
            for id in ids {
                let _ = me.connect(id);
            }
        });
    }
}

impl Default for Smb {
    fn default() -> Self {
        Self::new()
    }
}

/// 列出主機上的分享(用 python3-smbc); 主機、帳號密碼從 stdin 傳, 不會出現在指令列
pub fn list_shares(c: &Conn) -> Result<Vec<String>, String> {
    use std::io::Write;
    const CODE: &str = include_str!("../../../utils/smb-shares.py");
    let c = Conn { share: "x".into(), ..c.clone() };
    let c = clean(c)?;
    let mut child = std::process::Command::new("python3")
        .args(["-I", "-c", CODE])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("無法執行 python3: {e}"))?;
    let input = serde_json::json!({ "host": c.host, "user": c.user, "password": c.password, "domain": c.domain });
    if let Some(mut i) = child.stdin.take() {
        let _ = i.write_all(input.to_string().as_bytes());
    }
    // 最多等 20 秒
    let start = Instant::now();
    while child.try_wait().map_err(|e| e.to_string())?.is_none() {
        if start.elapsed() > Duration::from_secs(20) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("主機沒有回應".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let o = child.wait_with_output().map_err(|e| e.to_string())?;
    let v: serde_json::Value = serde_json::from_slice(&o.stdout)
        .map_err(|_| format!("無法列出分享: {}", String::from_utf8_lossy(&o.stderr).trim()))?;
    if let Some(e) = v["error"].as_str() {
        return Err(e.to_string());
    }
    Ok(v["shares"]
        .as_array()
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn(host: &str, share: &str) -> Conn {
        Conn { host: host.into(), share: share.into(), ..Conn::default() }
    }

    #[test]
    fn cleans_input() {
        let c = clean(conn("nas.local", "/Public/")).unwrap();
        assert_eq!((c.host.as_str(), c.share.as_str(), c.name.as_str()), ("nas.local", "Public", "Public (nas.local)"));
        // 整個 UNC 貼在主機欄
        let c = clean(conn(r"\\192.168.1.10\photos\2024", "")).unwrap();
        assert_eq!((c.host.as_str(), c.share.as_str()), ("192.168.1.10", "photos/2024"));
        let c = clean(conn("smb://nas/共用 資料夾", "")).unwrap();
        assert_eq!((c.host.as_str(), c.share.as_str()), ("nas", "共用 資料夾"));
        assert!(clean(conn("-o evil", "x")).is_err());
        // 只有主機: 整台主機
        let c = clean(conn(r"\\192.168.68.58", "")).unwrap();
        assert_eq!((c.host.as_str(), c.share.as_str(), c.name.as_str()), ("192.168.68.58", "", "192.168.68.58"));
        assert!(c.is_host());
        let c = clean(conn(r"\\192.168.68.58\", "")).unwrap();
        assert!(c.is_host());
        assert!(clean(conn("nas", "a/../b")).is_err());
        assert!(clean(Conn { password: "a\nb".into(), ..conn("nas", "x") }).is_err());
    }

    #[test]
    fn explains_errors() {
        assert!(
            explain("mount error(13): Permission denied\nRefer to the mount.cifs(8) manual page")
                .starts_with("帳號或密碼不對")
        );
        assert!(explain("mount error(113): could not connect to 10.0.0.9").starts_with("連不到主機"));
        assert_eq!(explain(""), "無法連線");
    }

    #[test]
    fn mount_paths() {
        assert_eq!(unescape_mount(r"/home/a\040b"), "/home/a b");
        assert!(is_mounted(Path::new("/")));
        assert!(!is_mounted(Path::new("/no/such/dir")));
    }

    #[test]
    fn unmounted_roots_and_save() {
        let dir = std::env::temp_dir().join(format!("cng6-smb-{}", std::process::id()));
        let file = dir.join("smb.json");
        std::fs::create_dir_all(&dir).unwrap();
        let s = Smb::with_paths(file.clone(), dir.join("mnt"));
        // 直接放一筆(不掛載), 看根目錄與存檔
        let c = clean(Conn { id: 3, user: "tim".into(), password: "pw".into(), ..conn("nas", "share") }).unwrap();
        s.0.conns.write().unwrap().push(c.clone());
        s.save(&s.0.conns.read().unwrap()).unwrap();
        // 整台主機: 不是根目錄
        let host = clean(Conn { id: 4, ..conn("nas", "") }).unwrap();
        s.0.conns.write().unwrap().push(host);
        let r = s.roots();
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].2, 3);
        assert!(s.view().iter().any(|v| v.id == 4 && v.host_only && !v.mounted));
        s.connect(4).unwrap();
        s.remove(4).unwrap();
        assert_eq!(r[0].0.path, dir.join("mnt/smb-3"));
        assert!(!r[0].1);
        let v = s.view();
        assert!(v[0].has_password && !v[0].mounted);
        let again = Smb::with_paths(file.clone(), dir.join("mnt"));
        assert_eq!(again.get(3).unwrap(), c);
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        // 沒掛著的拿掉: 不用 sudo
        s.remove(3).unwrap();
        assert!(s.roots().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
