#!/usr/bin/env python3
"""產生相簿用的離線地名表 src/plugins/photos/places.tsv(依 GPS 找地名, 不必連網查)。

    curl -LO https://download.geonames.org/export/dump/cities15000.zip && unzip cities15000.zip
    curl -LO https://download.geonames.org/export/dump/TW.zip && unzip TW.zip
    python3 utils/geonames.py cities15000.txt TW.txt > src/plugins/photos/places.tsv

- 資料來源 GeoNames(https://www.geonames.org/, CC BY 4.0)
- 每行: 種類 \t 名稱 \t 緯度 \t 經度 \t 人口
  - c: 人口 15000 以上的城市(全世界)
  - d: 台灣的鄉鎮市區(名稱含縣市, 例如「台北市中正區」): 每個區的中心點, 加上每個村里的位置
       (都用所屬區的名稱; 找最近的村里比只用區的中心點準, 不會在邊界附近算到隔壁區)
- 名稱優先用中文(別名裡全是漢字的), 沒有就用英文
"""

import sys


def han(s: str) -> bool:
    return bool(s) and all("一" <= c <= "鿿" or "㐀" <= c <= "䶿" for c in s)


def zh(row: list[str], suffixes: str = "") -> str:
    """中文名稱: 優先用結尾是 suffixes 其中一個字的(例如「區」), 再來是第一個漢字名稱"""
    names = [a for a in row[3].split(",") if han(a)]
    for n in names:
        if suffixes and n[-1] in suffixes:
            return n
    return names[0] if names else (row[2] or row[1])


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    out = sys.stdout
    out.write("# GeoNames cities15000 + TW (https://www.geonames.org/, CC BY 4.0), 由 utils/geonames.py 產生\n")
    with open(sys.argv[1], encoding="utf-8") as f:
        for line in f:
            c = line.rstrip("\n").split("\t")
            out.write(f"c\t{zh(c)}\t{float(c[4]):.3f}\t{float(c[5]):.3f}\t{c[14]}\n")
    rows = [line.rstrip("\n").split("\t") for line in open(sys.argv[2], encoding="utf-8")]
    # 縣市名稱統一用「台」(GeoNames 裡台北市、臺中市混用)
    counties = {(r[10], r[11]): zh(r, "市縣").replace("臺", "台") for r in rows if r[7] == "ADM2"}
    districts = {(r[10], r[11], r[12]): counties.get((r[10], r[11]), "") + zh(r, "區鄉鎮市") for r in rows if r[7] == "ADM3"}
    for r in rows:
        if r[7] in ("ADM3", "ADM4") and (name := districts.get((r[10], r[11], r[12]))):
            out.write(f"d\t{name}\t{float(r[4]):.4f}\t{float(r[5]):.4f}\t{r[14] if r[7] == 'ADM3' else 0}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
