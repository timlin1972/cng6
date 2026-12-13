#!/usr/bin/env python3
"""產生「台北交通」的車站資料: src/plugins/web/assets/transit-data.json

- 路線、站序、行車時間(估計)、班距寫在下面的 LINES / TIMING
- 車站座標和英文站名從 Wikidata 抓(CC0); 有新路線或新車站時改 LINES 再執行:
    python3 -I utils/transit-data.py
- 行車時間: 每條線用「全線大約幾分鐘」依站距分到每一段(站距長的段比較久), 只是估計
- 票價: 台北捷運用臺北捷運公司的官方票價表(data.taipei, 每一對車站); 新北捷運(輕軌、三鶯線)
  網頁依公告的費率用站距估; 機場捷運只有確定的台北車站—機場航廈
- 路線圖: 示意圖(像捷運公司的路網圖), 線只走水平、垂直、45 度, 每個站和站名都畫得下;
  方位和大致位置跟真實的一樣, 但不照比例; 位置寫在下面的 SCHEMA / VIA(手排的)
"""
import json, math, re, sys, urllib.parse, urllib.request
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "src/plugins/web/assets/transit-data.json"

# 路線: (代號, 名稱, 顏色, [(站號, 站名)...]); 每一條是一種「不用換車」的班次:
# 支線接駁(新北投、小碧潭)另外一條; 蘆洲線的車直通南勢角, 所以 OL 包含共用的那一段
# (跟前面路線共用的區段沿用前面的行車時間, 地圖上也只畫一次)
LINES = [
 ("BR","文湖線","#c48c31",[("BR01","動物園"),("BR02","木柵"),("BR03","萬芳社區"),("BR04","萬芳醫院"),("BR05","辛亥"),("BR06","麟光"),("BR07","六張犁"),("BR08","科技大樓"),("BR09","大安"),("BR10","忠孝復興"),("BR11","南京復興"),("BR12","中山國中"),("BR13","松山機場"),("BR14","大直"),("BR15","劍南路"),("BR16","西湖"),("BR17","港墘"),("BR18","文德"),("BR19","內湖"),("BR20","大湖公園"),("BR21","葫洲"),("BR22","東湖"),("BR23","南港軟體園區"),("BR24","南港展覽館")]),
 ("R","淡水信義線","#e3002c",[("R01","廣慈/奉天宮"),("R02","象山"),("R03","台北101/世貿"),("R04","信義安和"),("R05","大安"),("R06","大安森林公園"),("R07","東門"),("R08","中正紀念堂"),("R09","台大醫院"),("R10","台北車站"),("R11","中山"),("R12","雙連"),("R13","民權西路"),("R14","圓山"),("R15","劍潭"),("R16","士林"),("R17","芝山"),("R18","明德"),("R19","石牌"),("R20","唭哩岸"),("R21","奇岩"),("R22","北投"),("R23","復興崗"),("R24","忠義"),("R25","關渡"),("R26","竹圍"),("R27","紅樹林"),("R28","淡水")]),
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
 ("LB","三鶯線","#5bb6e5",[("LB01","頂埔"),("LB02","媽祖田"),("LB03","長壽山"),("LB04","橫溪"),("LB05","龍埔"),("LB06","三峽"),("LB07","台北大學"),("LB08","鶯歌"),("LB09","陶瓷老街"),("LB10","國華"),("LB11","永吉公園"),("LB12","鶯桃福德")]),
 ("K","安坑輕軌","#c3b091",[("K01","雙城"),("K02","玫瑰中國城"),("K03","台北小城"),("K04","耕莘安康院區"),("K05","景文科大"),("K06","安康"),("K07","陽光運動公園"),("K08","新和國小"),("K09","十四張")]),
]

# 每條線: 全線大約幾分鐘、班距(分鐘, 平均)、同一個系統(同系統在共用的站換車不用走路)
TIMING = {
    "BR": (39, 4, "BR"), "R": (52, 6, "R"), "R22A": (3, 10, "R"), "G": (36, 6, "G"), "G03A": (2, 10, "G"),
    "O": (44, 6, "O"), "OL": (10, 6, "O"), "BL": (46, 5, "BL"), "Y": (28, 8, "Y"), "A": (74, 12, "A"),
    "V": (24, 15, "V"), "VB": (8, 20, "V"), "K": (16, 12, "K"), "LB": (24, 9, "LB"),
}
# 機捷直達車: 只停這幾站, 每段分鐘
EXPRESS = [("A1", 0), ("A3", 11), ("A8", 13), ("A12", 11), ("A13", 3)]

# 路線圖上每個站的位置和站名放哪邊(l 左、r 右、t 上、b 下、tl / tr / bl / br 斜角)
# 單位: 大約 1 像素; 站距大約 50 ~ 80
SCHEMA = {
    # 淡水信義線
    "淡水": (197, 120, "l"), "紅樹林": (197, 200, "l"), "竹圍": (197, 272, "l"), "關渡": (197, 343, "l"),
    "忠義": (197, 420, "bl"), "復興崗": (278, 420, "b"), "北投": (344, 420, "b"), "新北投": (344, 355, "t"),
    "奇岩": (408, 420, "b"), "唭哩岸": (475, 420, "b"), "石牌": (508, 480, "r"), "明德": (508, 542, "r"),
    "芝山": (508, 603, "r"), "士林": (508, 668, "r"), "劍潭": (508, 733, "r"), "圓山": (508, 797, "r"),
    "民權西路": (508, 890, "tl"), "雙連": (508, 958, "l"), "中山": (508, 1025, "tl"), "台北車站": (508, 1148, "tr"),
    "台大醫院": (508, 1215, "l"), "中正紀念堂": (508, 1285, "bl"), "東門": (644, 1285, "br"),
    "大安森林公園": (722, 1285, "t"), "大安": (804, 1285, "tr"), "信義安和": (900, 1285, "t"),
    "台北101/世貿": (979, 1285, "b"), "象山": (1057, 1285, "t"), "廣慈/奉天宮": (1147, 1285, "b"),
    # 松山新店線
    "松山": (1063, 1025, "t"), "南京三民": (978, 1025, "t"), "台北小巨蛋": (903, 1025, "b"), "南京復興": (804, 1025, "tl"),
    "松江南京": (644, 1025, "tr"), "北門": (403, 1075, "l"), "西門": (403, 1148, "tl"), "小南門": (403, 1250, "l"),
    "古亭": (576, 1353, "l"), "台電大樓": (636, 1413, "r"), "公館": (688, 1465, "r"), "萬隆": (738, 1515, "r"),
    "景美": (788, 1565, "r"), "大坪林": (835, 1645, "r"), "七張": (835, 1723, "r"), "新店區公所": (835, 1790, "r"),
    "新店": (835, 1860, "r"), "小碧潭": (755, 1723, "b"),
    # 中和新蘆線
    "南勢角": (576, 1645, "l"), "景安": (576, 1575, "tl"), "永安市場": (576, 1493, "l"), "頂溪": (576, 1432, "l"),
    "忠孝新生": (644, 1148, "tr"), "行天宮": (644, 938, "r"), "中山國小": (590, 890, "t"), "大橋頭": (414, 890, "b"),
    "台北橋": (315, 890, "t"), "菜寮": (238, 922, "r"), "三重": (238, 998, "tr"), "先嗇宮": (238, 1065, "r"),
    "頭前庄": (238, 1138, "tr"), "新莊": (174, 1202, "r"), "輔大": (124, 1251, "r"), "丹鳳": (75, 1300, "r"),
    "迴龍": (75, 1350, "r"), "三重國小": (363, 813, "l"), "三和國中": (363, 748, "l"), "徐匯中學": (363, 683, "l"),
    "三民高中": (363, 615, "l"), "蘆洲": (363, 548, "l"),
    # 板南線
    "頂埔": (292, 1888, "r"), "永寧": (292, 1810, "l"), "土城": (292, 1730, "l"), "海山": (292, 1650, "l"),
    "亞東醫院": (292, 1568, "l"), "府中": (292, 1493, "l"), "板橋": (292, 1410, "l"), "新埔": (292, 1335, "r"),
    "江子翠": (292, 1262, "r"), "龍山寺": (292, 1188, "r"), "善導寺": (585, 1148, "b"), "忠孝復興": (804, 1148, "tr"),
    "忠孝敦化": (895, 1148, "b"), "國父紀念館": (972, 1148, "t"), "市政府": (1050, 1148, "b"), "永春": (1127, 1148, "b"),
    "後山埤": (1162, 1097, "r"), "昆陽": (1162, 1028, "r"), "南港": (1162, 960, "r"), "南港展覽館": (1162, 888, "l"),
    # 文湖線
    "動物園": (1120, 1607, "b"), "木柵": (1048, 1607, "b"), "萬芳社區": (995, 1555, "l"), "萬芳醫院": (995, 1497, "r"),
    "辛亥": (995, 1432, "r"), "麟光": (940, 1390, "b"), "六張犁": (866, 1390, "b"), "科技大樓": (804, 1355, "l"),
    "中山國中": (804, 937, "r"), "松山機場": (804, 873, "r"), "大直": (804, 807, "r"), "劍南路": (804, 741, "r"),
    "西湖": (830, 672, "t"), "港墘": (894, 672, "t"), "文德": (962, 672, "t"), "內湖": (1032, 672, "t"),
    "大湖公園": (1102, 672, "t"), "葫洲": (1162, 705, "r"), "東湖": (1162, 765, "r"), "南港軟體園區": (1162, 825, "l"),
    # 環狀線
    "十四張": (766, 1645, "t"), "秀朗橋": (691, 1610, "l"), "景平": (656, 1575, "t"), "中和": (457, 1575, "l"),
    "橋和": (422, 1540, "r"), "中原": (377, 1495, "r"), "板新": (332, 1450, "r"), "新埔民生": (238, 1330, "l"),
    "幸福": (168, 1051, "r"), "新北產業園區": (115, 998, "bl"),
    # 機場捷運(左邊一直往上)
    "新莊副都心": (-53, 790, "r"), "泰山": (-53, 751, "r"), "泰山貴和": (-53, 712, "r"), "體育大學": (-53, 673, "r"),
    "長庚醫院": (-53, 634, "r"), "林口": (-53, 595, "r"), "山鼻": (-53, 556, "r"), "坑口": (-53, 517, "r"),
    "機場第一航廈": (-53, 478, "r"), "機場第二航廈": (-53, 439, "r"), "機場旅館": (-53, 400, "r"), "大園": (-53, 361, "r"),
    "橫山": (-53, 322, "r"), "領航": (-53, 283, "r"), "高鐵桃園站": (-53, 244, "r"), "桃園體育園區": (-53, 205, "r"),
    "興南": (-53, 166, "r"), "環北": (-53, 127, "r"), "老街溪": (-53, 88, "r"),
    # 淡海輕軌
    "竿蓁林": (262, 200, "b"), "淡金鄧公": (318, 200, "t"), "淡江大學": (374, 200, "b"), "淡金北新": (430, 200, "t"),
    "新市一路": (486, 200, "b"), "淡水行政中心": (585, 200, "r"), "濱海義山": (585, 140, "l"), "濱海沙崙": (585, 77, "t"),
    "淡海新市鎮": (643, 77, "b"), "崁頂": (702, 77, "t"), "台北海洋大學": (510, 77, "b"), "沙崙": (435, 77, "t"),
    "漁人碼頭": (360, 77, "b"),
    # 安坑輕軌
    "新和國小": (688, 1693, "l"), "陽光運動公園": (688, 1747, "l"), "安康": (688, 1797, "l"), "景文科大": (660, 1856, "r"),
    "耕莘安康院區": (628, 1888, "b"), "台北小城": (565, 1888, "t"), "玫瑰中國城": (502, 1888, "b"), "雙城": (440, 1888, "t"),
    # 三鶯線
    "媽祖田": (208, 1888, "b"), "長壽山": (148, 1888, "b"), "橫溪": (90, 1888, "b"), "龍埔": (62, 1845, "r"),
    "三峽": (62, 1793, "r"), "台北大學": (62, 1740, "r"), "鶯歌": (62, 1688, "r"), "陶瓷老街": (62, 1636, "r"),
    "國華": (62, 1585, "r"), "永吉公園": (62, 1533, "r"), "鶯桃福德": (62, 1480, "r"),
}
# 兩站之間的轉角(依路線的站序, 在這一站之後經過哪些點)
VIA = {
    "R": {"R20": [(508, 420)]},
    "G": {"G04": [(835, 1612)], "G10": [(403, 1285)], "G13": [(403, 1025)]},
    "O": {"O09": [(644, 890)], "O13": [(238, 890)]},
    "OL": {"O09": [(644, 890)], "O12": [(363, 890)]},
    "BL": {"BL10": [(292, 1148)], "BL19": [(1162, 1148)]},
    "BR": {"BR05": [(995, 1390)], "BR07": [(804, 1390)], "BR15": [(804, 672)], "BR20": [(1162, 672)]},
    "Y": {"Y08": [(726, 1645)], "Y16": [(238, 1356)], "Y18": [(238, 1121)]},
    "A": {"A1": [(430, 1070), (358, 998)], "A3": [(-53, 830)]},
    "VB": {},
    "V": {},
    "K": {"K05": [(688, 1828)], "K08": [(718, 1693)]},
    "LB": {"LB04": [(62, 1888)]},
}
SHIFT_X = 140  # 讓最左邊(機場捷運)的站名也在畫面裡

# 哪個營運系統(票價分開算)
SYSTEM = {"A": "TYMC", "AX": "TYMC", "V": "NTMC", "VB": "NTMC", "K": "NTMC", "LB": "NTMC"}  # 其他: TRTC
# 臺北捷運系統票價(data.taipei, Big5 CSV: 起站,訖站,全票票價,優惠票價,距離)
FARE_URL = "https://data.taipei/api/dataset/4acb4911-0360-4063-808d-fcee629508b3/resource/893c2f2a-dcfd-407b-b871-394a14105532/download"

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
    with urllib.request.urlopen(urllib.request.Request(FARE_URL, headers={"User-Agent": "cng6-transit-data/1.0"}), timeout=120) as r:
        fares = r.read().decode("big5", errors="replace")
    build(items, fares)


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


def fare_table(text, stations):
    """台北捷運票價 → (站名清單, 每一對的票價字串: (票價-20)/5 一個字)"""
    import csv, io
    rows = list(csv.reader(io.StringIO(text)))[1:]
    fare = {}
    for r in rows:
        if len(r) >= 3 and r[2].strip().isdigit():
            fare[(r[0].strip().replace("臺", "台"), r[1].strip().replace("臺", "台"))] = int(r[2])
    names = sorted({a for a, _ in fare} & {s["name"] for s in stations.values()})
    missing = sorted({a for a, _ in fare} - set(names))
    if missing:
        print("票價表裡有、路線裡沒有的站:", missing, file=sys.stderr)
    code = []
    for a in names:
        for b in names:
            f = fare.get((a, b), fare.get((b, a)))
            if f is None or f < 20 or (f - 20) % 5 or f > 65:
                sys.exit(f"票價怪怪的: {a} → {b}: {f}")
            code.append(str((f - 20) // 5))
    return {"st": names, "fare": "".join(code)}


def layout(stations, lines):
    """路線圖上的位置: 照 SCHEMA; 轉角照 VIA"""
    missing = [n for n in stations if n not in SCHEMA]
    if missing:
        sys.exit(f"SCHEMA 裡沒有這些站: {missing}")
    for n, s in stations.items():
        x, y, side = SCHEMA[n]
        s["x"], s["y"], s["lp"] = x + SHIFT_X, y, side
    for l in lines:
        v = VIA.get(l["id"], {})
        l["via"] = [[[x + SHIFT_X, y] for x, y in v.get(c, [])] for c in l["stops"][:-1]]
        extra = set(v) - set(l["stops"][:-1])
        if extra:
            sys.exit(f"VIA {l['id']} 的站不對: {extra}")


coords_st = {}


def build(items, fares=None):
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
    for nm, s in stations.items():
        for c in s["codes"]:
            coords_st[c] = nm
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
        km_ = [round(km(coords[a], coords[b]) * 1.15, 2) for a, b in pairs]  # 軌道比直線長一點
        lines.append({"id": lid, "name": name, "color": color, "fam": fam, "hw": hw, "sys": SYSTEM.get(lid, "TRTC"), "stops": [c for c, _ in sts], "min": mins, "km": km_})
    a = next(l for l in lines if l["id"] == "A")
    lines.append({"id": "AX", "name": "機場捷運直達車", "color": a["color"], "fam": "A", "hw": 15, "sys": "TYMC", "stops": [c for c, _ in EXPRESS], "min": [m for _, m in EXPRESS[1:]], "km": [0] * (len(EXPRESS) - 1), "express": True})
    layout(stations, lines)  # lat / lng 留著: 「最近的站」要用
    out = {
        "source": "車站位置、英文站名: Wikidata(CC0); 台北捷運票價: 臺北大眾捷運股份有限公司(政府資料開放授權); 行車時間為估計值",
        "trtc": fare_table(fares, stations),
        "stations": sorted(stations.values(), key=lambda s: s["codes"][0]),
        "lines": lines,
    }
    OUT.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(f"{len(stations)} 個車站, {len(lines)} 條路線 → {OUT}")


if __name__ == "__main__":
    main()
