//! 依 GPS 找地名(離線), 資料是 GeoNames(`places.tsv`, 由 utils/geonames.py 產生):
//!
//! - 台灣: 最近的村里所在的鄉鎮市區, 例如「台北市中正區」
//! - 其他地方: 人口 15000 以上的城市; 大城市附近的歸到大城市, 不然相簿會被切得太碎:
//!   20 公里內有人口 20 萬以上的城市就用它, 否則用 60 公里內最近的城市

use std::collections::HashMap;
use std::sync::OnceLock;

const DATA: &str = include_str!("places.tsv");
const BIG: u32 = 200_000;
const BIG_KM: f64 = 20.0;
const NEAR_KM: f64 = 60.0;
/// 離最近的台灣村里(或區的中心)多遠以內算在台灣
const DISTRICT_KM: f64 = 8.0;

struct Place {
    name: &'static str,
    lat: f64,
    lng: f64,
    pop: u32,
    /// 台灣的鄉鎮市區(否則是城市)
    district: bool,
}

/// 以 1 度為格子的索引
struct Index {
    places: Vec<Place>,
    grid: HashMap<(i32, i32), Vec<usize>>,
}

fn index() -> &'static Index {
    static I: OnceLock<Index> = OnceLock::new();
    I.get_or_init(|| {
        let mut places = Vec::new();
        let mut grid: HashMap<(i32, i32), Vec<usize>> = HashMap::new();
        for line in DATA.lines().filter(|l| !l.starts_with('#')) {
            let mut c = line.split('\t');
            let (Some(kind), Some(name), Some(lat), Some(lng), Some(pop)) =
                (c.next(), c.next(), c.next(), c.next(), c.next())
            else {
                continue;
            };
            let (Ok(lat), Ok(lng)) = (lat.parse::<f64>(), lng.parse::<f64>()) else { continue };
            grid.entry(cell(lat, lng)).or_default().push(places.len());
            places.push(Place { name, lat, lng, pop: pop.parse().unwrap_or(0), district: kind == "d" });
        }
        Index { places, grid }
    })
}

fn cell(lat: f64, lng: f64) -> (i32, i32) {
    (lat.floor() as i32, lng.floor() as i32)
}

/// 兩點距離(公里)
pub fn km(a: (f64, f64), b: (f64, f64)) -> f64 {
    let (la1, la2) = (a.0.to_radians(), b.0.to_radians());
    let dla = la2 - la1;
    let dlo = (b.1 - a.1).to_radians();
    let h = (dla / 2.0).sin().powi(2) + la1.cos() * la2.cos() * (dlo / 2.0).sin().powi(2);
    6371.0 * 2.0 * h.sqrt().min(1.0).asin()
}

/// 照片拍攝地的名稱
pub fn name(lat: f64, lng: f64) -> Option<&'static str> {
    let idx = index();
    let (cy, cx) = cell(lat, lng);
    let mut district: Option<(f64, &Place)> = None;
    let mut big: Option<(f64, &Place)> = None;
    let mut near: Option<(f64, &Place)> = None;
    for dy in -1..=1 {
        for dx in -1..=1 {
            // 經度跨過 ±180
            let x = (cx + dx + 180).rem_euclid(360) - 180;
            for &i in idx.grid.get(&(cy + dy, x)).into_iter().flatten() {
                let p = &idx.places[i];
                let d = km((lat, lng), (p.lat, p.lng));
                if p.district {
                    if d <= DISTRICT_KM && district.is_none_or(|(dd, _)| d < dd) {
                        district = Some((d, p));
                    }
                    continue;
                }
                if p.pop >= BIG
                    && d <= BIG_KM
                    && big.is_none_or(|(bd, bp)| p.pop > bp.pop || (p.pop == bp.pop && d < bd))
                {
                    big = Some((d, p));
                }
                if d <= NEAR_KM && near.is_none_or(|(nd, _)| d < nd) {
                    near = Some((d, p));
                }
            }
        }
    }
    district.or(big).or(near).map(|(_, p)| p.name)
}

/// 依名稱找地點(繁簡、大小寫不分; 會去掉「市、縣、區」等字尾再比), 回傳離 `near` 最近的那個與距離(公里)
pub fn find_near(name: &str, near: (f64, f64)) -> Option<(&'static str, f64, f64, f64)> {
    let want = strip_suffix(&crate::zhfold::fold(name.trim()));
    if want.chars().count() < 2 {
        return None;
    }
    index()
        .places
        .iter()
        .filter(|p| strip_suffix(&crate::zhfold::fold(p.name)) == want)
        .map(|p| (p.name, p.lat, p.lng, km(near, (p.lat, p.lng))))
        .min_by(|a, b| a.3.total_cmp(&b.3))
}

fn strip_suffix(s: &str) -> String {
    for suf in ["自治州", "自治县", "地区", "市", "县", "区", "镇", "乡", "州"] {
        if let Some(t) = s.strip_suffix(suf).filter(|t| t.chars().count() >= 2) {
            return t.to_string();
        }
    }
    s.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_places() {
        // 台灣: 鄉鎮市區; 國外: 城市(大阪市內都算大阪); 海上沒有
        assert_eq!(name(25.0786, 121.5755), Some("台北市內湖區"));
        assert_eq!(name(25.0110, 121.4630), Some("新北市板橋區"));
        assert_eq!(name(25.0436, 121.5099), Some("台北市中正區"));
        assert_eq!(name(23.9769, 121.6044), Some("花蓮縣花蓮市"));
        // 靠近區的邊界: 用最近的村里判斷(只看區的中心點會算成蘆洲區)
        assert_eq!(name(25.0607, 121.4508), Some("新北市新莊區"));
        assert_eq!(name(24.15, 120.68), Some("台中市北區"));
        assert_eq!(name(34.6937, 135.5023), Some("大阪"));
        assert_eq!(name(34.6500, 135.5100), Some("大阪"));
        assert_eq!(name(20.0, 140.0), None);
        assert!((km((25.0, 121.0), (26.0, 121.0)) - 111.2).abs() < 0.5);
        // 依名稱找(繁簡不分、去掉市)
        let (n, lat, _, _) = find_near("開封市", (34.8, 114.3)).unwrap();
        assert_eq!(n, "开封");
        assert!((lat - 34.8).abs() < 0.1);
        assert!(find_near("武威", (37.9, 102.6)).unwrap().3 < 20.0);
        assert!(find_near("不存在的地方", (0.0, 0.0)).is_none());
    }
}
