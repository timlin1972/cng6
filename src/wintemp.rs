//! WSL 上讀 Windows 的溫度。
//!
//! WSL 的 Linux 核心看不到溫度感測器(hwmon 只有 AC、電池), 改從 Windows 讀:
//! 效能計數器 `Win32_PerfFormattedData_Counters_ThermalZoneInformation`(ACPI 溫度區),
//! 不需要系統管理員權限。這是 BIOS 提供的溫度區, 通常比 CPU 核心溫度低、反應也慢,
//! 看趨勢與過熱警告夠用。
//!
//! 叫一次 powershell.exe 要 0.6~0.9 秒(第一次冷啟動可能十幾秒), 所以在背景 thread
//! 每 30 秒讀一次, `get()` 只拿最後的結果, 不會卡住呼叫的人。

use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// 顯示在溫度旁邊的名稱
pub const LABEL: &str = "Windows ACPI";

/// 讀取間隔
const INTERVAL: Duration = Duration::from_secs(30);
/// 讀不到時多久再試(例如 WSL interop 被關掉)
const RETRY: Duration = Duration::from_secs(300);
/// 結果多久沒更新就不用
const STALE: Duration = Duration::from_secs(150);
/// powershell 最多等多久
const TIMEOUT: Duration = Duration::from_secs(30);

const PS_DEFAULT: &str = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
/// 每個溫度區一行: 「HighPrecisionTemperature Temperature」(0.1 K、K)
const SCRIPT: &str = "Get-CimInstance Win32_PerfFormattedData_Counters_ThermalZoneInformation | \
    ForEach-Object { \"$($_.HighPrecisionTemperature) $($_.Temperature)\" }";

static LATEST: Mutex<Option<(f32, Instant)>> = Mutex::new(None);
static STARTED: OnceLock<bool> = OnceLock::new();

/// Windows 最新的溫度(°C); 不是 WSL、讀不到或太久沒更新時是 None。
/// 第一次呼叫時(而且是 WSL)才開始背景讀取。
pub fn get() -> Option<f32> {
    if !*STARTED.get_or_init(start) {
        return None;
    }
    let latest = *LATEST.lock().unwrap();
    latest.filter(|(_, at)| at.elapsed() < STALE).map(|(t, _)| t)
}

fn is_wsl() -> bool {
    std::fs::read_to_string("/proc/sys/kernel/osrelease").is_ok_and(|s| s.to_lowercase().contains("microsoft"))
}

fn start() -> bool {
    if !is_wsl() {
        return false;
    }
    let ps = if std::path::Path::new(PS_DEFAULT).exists() { PS_DEFAULT } else { "powershell.exe" };
    std::thread::Builder::new()
        .name("wintemp".into())
        .spawn(move || {
            loop {
                let t = read(ps);
                if let Some(t) = t {
                    *LATEST.lock().unwrap() = Some((t, Instant::now()));
                }
                std::thread::sleep(if t.is_some() { INTERVAL } else { RETRY });
            }
        })
        .is_ok()
}

/// 叫 powershell 讀一次
fn read(ps: &str) -> Option<f32> {
    let mut child = Command::new(ps)
        .args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if start.elapsed() < TIMEOUT => std::thread::sleep(Duration::from_millis(100)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut out = String::new();
    child.stdout.take()?.read_to_string(&mut out).ok()?;
    parse(&out)
}

/// 解析 powershell 的輸出, 回傳最高的溫度(°C)
fn parse(out: &str) -> Option<f32> {
    out.lines()
        .filter_map(|line| {
            let mut it = line.split_whitespace().map(|v| v.parse::<f64>().ok());
            let high = it.next().flatten();
            let low = it.next().flatten();
            // 優先用 0.1 K 的高精度值, 沒有(0)時用整數 K
            let kelvin = match (high, low) {
                (Some(h), _) if h > 0.0 => h / 10.0,
                (_, Some(k)) if k > 0.0 => k,
                _ => return None,
            };
            let c = (kelvin - 273.15) as f32;
            // 不合理的值不要(有些溫度區會回報 0 K 或固定的怪值)
            (-30.0..=150.0).contains(&c).then_some(c)
        })
        .fold(None, |m: Option<f32>, t| Some(m.map_or(t, |m| m.max(t))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_zones() {
        // 高精度值優先, 取最高的那一區
        let t = parse("3322 332\r\n3362 336\r\n").unwrap();
        assert!((t - 63.05).abs() < 0.01);
        // 沒有高精度值時用整數 K
        let t = parse("0 330\n").unwrap();
        assert!((t - 56.85).abs() < 0.01);
        // 沒有資料、不合理的值
        assert_eq!(parse(""), None);
        assert_eq!(parse("0 0\n"), None);
        assert_eq!(parse("9999 999\n"), None);
        assert_eq!(parse("abc\n"), None);
    }
}
