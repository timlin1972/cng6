#!/usr/bin/env python3
"""產生「台北交通」的車站資料: src/plugins/web/assets/transit-data.json

- 路線、站序、行車時間(估計)、班距寫在下面的 LINES / TIMING
- 車站座標和英文站名從 Wikidata 抓(CC0); 有新路線或新車站時改 LINES 再執行:
    python3 -I utils/transit-data.py
- 行車時間: 每條線用「全線大約幾分鐘」依站距分到每一段(站距長的段比較久), 只是估計
"""
import json, math, re, sys, urllib.parse, urllib.request
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "src/plugins/web/assets/transit-data.json"

# 路線: (代號, 名稱, 顏色, [(站號, 站名)...]); 每一條是一種「不用換車」的班次:
# 支線接駁(新北投、小碧潭)另外一條; 蘆洲線的車直通南勢角, 所以 OL 包含共用的那一段
# (跟前面路線共用的區段沿用前面的行車時間, 地圖上也只畫一次)
LINES = [
 ("BR","文湖線","#c48c31",[("BR01","動物園"),("BR02","木柵"),("BR03","萬芳社區"),("BR04","萬芳醫院"),("BR05","辛亥"),("BR06","麟光"),("BR07","六張犁"),("BR08","科技大樓"),("BR09","大安"),("BR10","忠孝復興"),("BR11","南京復興"),("BR12","中山國中"),("BR13","松山機場"),("BR14","大直"),("BR15","劍南路"),("BR16","西湖"),("BR17","港墘"),("BR18","文德"),("BR19","內湖"),("BR20","大湖公園"),("BR21","葫洲"),("BR22","東湖"),("BR23","南港軟體園區"),("BR24","南港展覽館")]),
 ("R","淡水信義線","#e3002c",[("R02","象山"),("R03","台北101/世貿"),("R04","信義安和"),("R05","大安"),("R06","大安森林公園"),("R07","東門"),("R08","中正紀念堂"),("R09","台大醫院"),("R10","台北車站"),("R11","中山"),("R12","雙連"),("R13","民權西路"),("R14","圓山"),("R15","劍潭"),("R16","士林"),("R17","芝山"),("R18","明德"),("R19","石牌"),("R20","唭哩岸"),("R21","奇岩"),("R22","北投"),("R23","復興崗"),("R24","忠義"),("R25","關渡"),("R26","竹圍"),("R27","紅樹林"),("R28","淡水")]),
 ("R22A","新北投支線","#fd92a3",[("R22","北投"),("R22A","新北投")]),
 ("G","松山新店線","#008659",[("G01","新店"),("G02","新店區公所"),("G03","七張"),("G04","大坪林"),("G05","景美"),("G06","萬隆"),("G07","公館"),("G08","台電大樓"),("G09","古亭"),("G10","中正紀念堂"),("G11","小南門"),("G12","西門"),("G13","北門"),("G14","中山"),("G15","松江南京"),("G16","南京復興"),("G17","台北小巨蛋"),("G18","南京三民"),("G19","松山")]),
 ("G03A","小碧潭支線","#cfdb00",[("G03","七張"),("G03A","小碧潭")]),
 ("O","中和新蘆線","#f8b61c",[("O01","南勢角"),("O02","景安"),("O03","永安市場"),("O04","頂溪"),("O05","古亭"),("O06","東門"),("O07","忠孝新生"),("O08","松江南京"),("O09","行天宮"),("O10","中山國小"),("O11","民權西路"),("O12","大橋頭"),("O13","台北橋"),("O14","菜寮"),("O15","三重"),("O16","先嗇宮"),("O17","頭前庄"),("O18","新莊"),("O19","輔大"),("O20","丹鳳"),("O21","迴龍")]),
 ("OL","中和新蘆線(蘆洲)","#f8b61c",[("O01","南勢角"),("O02","景安"),("O03","永安市場"),("O04","頂溪"),("O05","古亭"),("O06","東門"),("O07","忠孝新生"),("O08","松江南京"),("O09","行天宮"),("O10","中山國小"),("O11","民權西路"),("O12","大橋頭"),("O50","三重國小"),("O51","三和國中"),("O52","徐匯中學"),("O53","三民高中"),("O54","蘆洲")]),
 ("BL","板南線","#0070bd",[("BL01","頂埔"),("BL02","永寧"),("BL03","土城"),("BL04","海山"),("BL05","亞東醫院"),("BL06","府中"),("BL07","板橋"),("BL08","新埔"),("BL09","江子翠"),("BL10","龍山寺"),("BL11","西門"),("BL12","台北車站"),("BL13","善導寺"),("BL14","忠孝新生"),("BL15","忠孝復興"),("BL16","忠孝敦化"),("BL17","國父紀念館"),("BL18","市政府"),("BL19","永春"),("BL20","後山埤"),("BL21","昆陽"),("BL22","南港"),("BL23","南港展覽館")]),
 ("Y","環狀線","#ffdb00",[("Y07","大坪林"),("Y08","十四張"),("Y09","秀朗橋"),("Y10","景平"),("Y11","景安"),("Y12","中和"),("Y13","橋和"),("Y14","中原"),("Y15","板新"),("Y16","板橋"),("Y17","新埔民生"),("Y18","頭前庄"),("Y19","幸福"),("Y20","新北產業園區")]),
 ("A","機場捷運","#8246af",[("A1","台北車站"),("A2","三重"),("A3","新北產業園區"),("A4","新莊副都心"),("A5","泰山"),("A6","泰山貴和"),("A7","體育大學"),("A8","長庚醫院"),("A9","林口"),("A10","山鼻"),("A11","坑口"),("A12","機場第一航廈"),("A13","機場第二航廈"),("A14a","機場旅館"),("A15","大園"),("A16","橫山"),("A17","領航"),("A18","高鐵桃園站"),("A19","桃園體育園區"),("A20","興南"),("A21","環北"),("A22","老街溪")]),
 ("V","淡海輕軌綠山線","#e5554f",[("V01","紅樹林"),("V02","竿蓁林"),("V03","淡金鄧公"),("V04","淡江大學"),("V05","淡金北新"),("V06","新市一路"),("V07","淡水行政中心"),("V08","濱海義山"),("V09","濱海沙崙"),("V10","淡海新市鎮"),("V11","崁頂")]),
 ("VB","淡海輕軌藍海線","#e5554f",[("V09","濱海沙崙"),("V28","台北海洋大學"),("V27","沙崙"),("V26","漁人碼頭")]),
 ("K","安坑輕軌","#c3b091",[("K01","雙城"),("K02","玫瑰中國城"),("K03","台北小城"),("K04","耕莘安康院區"),("K05","景文科大"),("K06","安康"),("K07","陽光運動公園"),("K08","新和國小"),("K09","十四張")]),
]

# 每條線: 全線大約幾分鐘、班距(分鐘, 平均)、同一個系統(同系統在共用的站換車不用走路)
TIMING = {
    "BR": (39, 4, "BR"), "R": (50, 6, "R"), "R22A": (3, 10, "R"), "G": (36, 6, "G"), "G03A": (2, 10, "G"),
    "O": (44, 6, "O"), "OL": (10, 6, "O"), "BL": (46, 5, "BL"), "Y": (28, 8, "Y"), "A": (74, 12, "A"),
    "V": (24, 15, "V"), "VB": (8, 20, "V"), "K": (16, 12, "K"),
}
# 機捷直達車: 只停這幾站, 每段分鐘
EXPRESS = [("A1", 0), ("A3", 11), ("A8", 13), ("A12", 11), ("A13", 3)]

QUERIES = [
"SELECT ?s ?zh ?en ?code ?line ?lineLabel ?coord WHERE {\n  SERVICE wikibase:box { ?s wdt:P625 ?coord . bd:serviceParam wikibase:cornerSouthWest \"Point(121.15 24.85)\"^^geo:wktLiteral . bd:serviceParam wikibase:cornerNorthEast \"Point(121.70 25.25)\"^^geo:wktLiteral . }\n  ?s wdt:P31/wdt:P279* wd:Q928830 .\n  OPTIONAL { ?s p:P296 ?cs . ?cs ps:P296 ?code . }\n  OPTIONAL { ?s wdt:P81 ?line . }\n  OPTIONAL { ?s rdfs:label ?zh FILTER(LANG(?zh)=\"zh-tw\") }\n  OPTIONAL { ?s rdfs:label ?en FILTER(LANG(?en)=\"en\") }\n  SERVICE wikibase:label { bd:serviceParam wikibase:language \"zh-tw,zh,en\". }\n}\n",
"SELECT ?s ?zh ?en ?code ?coord ?t WHERE {\n  SERVICE wikibase:box { ?s wdt:P625 ?coord . bd:serviceParam wikibase:cornerSouthWest \"Point(121.38 24.93)\"^^geo:wktLiteral . bd:serviceParam wikibase:cornerNorthEast \"Point(121.50 25.20)\"^^geo:wktLiteral . }\n  ?s wdt:P31 ?t . ?t wdt:P279* wd:Q55488 .\n  OPTIONAL { ?s wdt:P296 ?code . }\n  OPTIONAL { ?s rdfs:label ?zh FILTER(LANG(?zh)=\"zh-tw\") }\n  OPTIONAL { ?s rdfs:label ?en FILTER(LANG(?en)=\"en\") }\n}\n",
"SELECT DISTINCT ?s ?zh ?en ?code ?coord WHERE {\n  SERVICE wikibase:box { ?s wdt:P625 ?coord . bd:serviceParam wikibase:cornerSouthWest \"Point(121.38 24.92)\"^^geo:wktLiteral . bd:serviceParam wikibase:cornerNorthEast \"Point(121.52 25.21)\"^^geo:wktLiteral . }\n  ?s rdfs:label ?zh FILTER(LANG(?zh)=\"zh-tw\" && REGEX(?zh, \"(淡江大學|濱海義山|濱海沙崙|淡海新市鎮|崁頂|海洋大學|沙崙|漁人碼頭|雙城|臺北小城|台北小城|耕莘安康|景文科大|安康|陽光運動公園|新和國小)站$\"))\n  OPTIONAL { ?s wdt:P296 ?code . }\n  OPTIONAL { ?s rdfs:label ?en FILTER(LANG(?en)=\"en\") }\n}\n",
"SELECT DISTINCT ?s ?l ?code ?coord WHERE {\n  SERVICE wikibase:box { ?s wdt:P625 ?coord . bd:serviceParam wikibase:cornerSouthWest \"Point(121.47 24.93)\"^^geo:wktLiteral . bd:serviceParam wikibase:cornerNorthEast \"Point(121.53 24.98)\"^^geo:wktLiteral . }\n  ?s rdfs:label ?l FILTER(REGEX(?l, \"雙城|耕莘|Shuangcheng|Cardinal Tien\", \"i\"))\n  OPTIONAL { ?s wdt:P296 ?code . }\n}\n"
]


def sparql(q):
    url = "https://query.wikidata.org/sparql?" + urllib.parse.urlencode({"query": q})
    req = urllib.request.Request(url, headers={"Accept": "application/sparql-results+json", "User-Agent": "cng6-transit-data/1.0"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.load(r)["results"]["bindings"]


def main():
    rows = []
    for q in QUERIES:
        rows += sparql(q)
    items = {}
    for x in rows:
        q = x["s"]["value"].rsplit("/", 1)[1]
        it = items.setdefault(q, {"codes": set(), "zh": None, "en": None})
        code = x.get("code", {}).get("value")
        if code:
            it["codes"].add(code)
        for k in ("zh", "en", "l"):
            if k in x:
                v = x[k]["value"]
                if k == "l":
                    if re.search(r"[\u4e00-\u9fff]", v):
                        it["zh"] = it["zh"] or v
                    else:
                        it["en"] = it["en"] or v
                elif not it[k]:
                    it[k] = v
        m = re.match(r"Point\(([-\d.]+) ([-\d.]+)\)", x["coord"]["value"])
        it["coord"] = (float(m[2]), float(m[1]))
    build(items)


def norm(s):
    return (s or "").replace("臺", "台").replace("捷運", "").replace("（", "(").split("(")[0].strip().removesuffix("站")


def km(a, b):
    la1, lo1 = map(math.radians, a)
    la2, lo2 = map(math.radians, b)
    return 2 * 6371 * math.asin(math.sqrt(math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2))


def en_name(s):
    s = re.sub(r"\s*\(.*?\)", "", s or "")
    s = re.sub(r"\s+(MRT |Metro |LRT |light rail )?[Ss]tation$", "", s).strip()
    return {"Jinwen University of Science and Technology": "Jinwen University"}.get(s, s)


def build(items):
    bycode = {}
    for it in items.values():
        for c in it["codes"]:
            bycode.setdefault(c, []).append(it)

    def find(code, nm):
        c = [it for it in bycode.get(code, []) if norm(it["zh"]).startswith(norm(nm)[:2])] or bycode.get(code, [])
        if not c:
            # Wikidata 少了這個站號: 用站名找
            c = [it for it in items.values() if norm(it["zh"]) == norm(nm) and it["codes"]]
        if not c:
            sys.exit(f"找不到 {code} {nm}")
        c.sort(key=lambda it: "Station" not in (it["en"] or ""))
        return c[0]

    stations, coords = {}, {}
    for lid, _, _, sts in LINES:
        for code, nm in sts:
            it = find(code, nm)
            s = stations.setdefault(nm, {"name": nm, "en": en_name(it["en"]), "codes": [], "pts": []})
            if code not in s["codes"]:
                s["codes"].append(code)
                s["pts"].append(it["coord"])
            coords[code] = it["coord"]
    for s in stations.values():
        s["lat"] = round(sum(p[0] for p in s["pts"]) / len(s["pts"]), 6)
        s["lng"] = round(sum(p[1] for p in s["pts"]) / len(s["pts"]), 6)
        del s["pts"]
    lines = []
    seg = {}  # 已經有的區段 → 分鐘(共用區段沿用)
    for lid, name, color, sts in LINES:
        total, hw, fam = TIMING[lid]
        pairs = [(a, b) for (a, _), (b, _) in zip(sts, sts[1:])]
        own = [p for p in pairs if p not in seg]
        w = {p: 0.8 + km(coords[p[0]], coords[p[1]]) for p in own}
        mine = {p: round(total * w[p] / sum(w.values()), 1) for p in own}
        mins = [seg.get(p, mine.get(p)) for p in pairs]
        seg.update(mine)
        lines.append({"id": lid, "name": name, "color": color, "fam": fam, "hw": hw, "stops": [c for c, _ in sts], "min": mins})
    a = next(l for l in lines if l["id"] == "A")
    lines.append({"id": "AX", "name": "機場捷運直達車", "color": a["color"], "fam": "A", "hw": 15, "stops": [c for c, _ in EXPRESS], "min": [m for _, m in EXPRESS[1:]], "express": True})
    out = {
        "source": "車站座標、英文站名: Wikidata(CC0); 行車時間為估計值",
        "stations": sorted(stations.values(), key=lambda s: s["codes"][0]),
        "lines": lines,
    }
    OUT.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(f"{len(stations)} 個車站, {len(lines)} 條路線 → {OUT}")


if __name__ == "__main__":
    main()
