#!/usr/bin/env python3
"""產生「台北交通」的車站資料: src/plugins/web/assets/transit-data.json

- 路線、站序、行車時間(估計)、班距寫在下面的 LINES / TIMING
- 車站座標和英文站名從 Wikidata 抓(CC0); 有新路線或新車站時改 LINES 再執行:
    python3 -I utils/transit-data.py
  只改了路線圖的位置(SCHEMA / VIA)時不用上網: python3 -I utils/transit-data.py --layout
- 行車時間: 每條線用「全線大約幾分鐘」依站距分到每一段(站距長的段比較久), 只是估計
- 票價: 台北捷運用臺北捷運公司的官方票價表(data.taipei, 每一對車站); 新北捷運(輕軌、三鶯線)
  網頁依公告的費率用站距估; 機場捷運只有確定的台北車站—機場航廈
- 路線圖: 示意圖(像捷運公司的路網圖), 線只走水平、垂直、45 度, 每個站和站名都畫得下;
  方位和大致位置跟真實的一樣, 但不照比例; 形狀寫在下面的 SCHEMA / VIA, 轉乘站之間的站平均分開
  (站距盡量一樣, 大約 52), 站名自動找不會疊到的那一邊
- 轉乘: 站名一樣的不一定是同一個車站。同一個車站(轉乘站)合成一個; 不同的車站(SPLIT 裡的站號)
  各自一個, 用 XFERS 連起來: 連通道(passage, 地下 / 天橋走過去, 不同公司要先刷卡出站再進站)或
  站外轉乘(outside, 出站走一段路), 都寫走路幾分鐘; 名字不同的也可以(新埔 ↔ 新埔民生)。
  照臺北捷運官方路網圖的標示
- 河(淡水河、基隆河、新店溪、大漢溪、景美溪)畫在路線圖最底下: 形狀寫在 RIVERS, 哪兩站之間過河
  寫在 RIVER_CROSS, 產生時會檢查(過河的兩站之間通常比較久, 也常常換了行政區)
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

# 跟同名的站不是同一個車站的站號(各自一個站; 站的 id 用站號, 其他的站 id 用站名)
SPLIT = {"A1", "A2", "A3", "LB01", "V01", "K09", "Y16"}
# 不同車站之間的轉乘: (站號, 站號, passage 連通道 | outside 站外轉乘, 走路幾分鐘[, 說明])
XFERS = [
    ("A1", "R10", "passage", 8),  # 機捷台北車站 ↔ 台北車站(淡水信義線、板南線)
    ("A1", "G13", "passage", 6),  # 機捷台北車站 ↔ 北門(比較近)
    ("A2", "O15", "passage", 5),
    ("A3", "Y20", "passage", 4),
    ("LB01", "BL01", "passage", 3),
    ("V01", "R27", "passage", 5, "不同公司, 要先刷卡出站再進站"),
    ("K09", "Y08", "passage", 3),
    ("Y16", "BL07", "outside", 6),
    ("Y17", "BL08", "outside", 7),  # 新埔民生 ↔ 新埔
]
# 照 SCHEMA 的位置擺、不平均分開的站(站的 id)
PIN = {"A2", "A3", "Y16", "板橋", "三重", "紅樹林", "十四張", "龍山寺"}

# 路線圖上每個站的位置和站名想放哪邊(l 左、r 右、t 上、b 下、tl / tr / bl / br 斜角; 會疊到就換)
# 單位: 大約 1 像素; 轉乘站、端點站照這裡擺, 中間的站只用來決定線的形狀(最後會平均分開)
SCHEMA = {
    # 淡水信義線
    "淡水": (364, 342, "l"), "紅樹林": (364, 394, "l"), "V01": (388, 394, "b"), "竹圍": (364, 446, "l"), "關渡": (364, 498, "l"),
    "忠義": (364, 550, "bl"), "復興崗": (372, 594, "b"), "北投": (424, 594, "b"), "新北投": (424, 542, "t"),
    "奇岩": (476, 594, "b"), "唭哩岸": (508, 614, "b"), "石牌": (508, 666, "r"), "明德": (508, 718, "r"),
    "芝山": (508, 770, "r"), "士林": (508, 822, "r"), "劍潭": (508, 874, "r"), "圓山": (508, 926, "r"),
    "民權西路": (508, 978, "tl"), "雙連": (508, 1030, "l"), "中山": (508, 1082, "tl"), "台北車站": (508, 1148, "tr"), "A1": (472, 1112, "l"),
    "台大醫院": (508, 1200, "l"), "中正紀念堂": (508, 1252, "bl"), "東門": (612, 1252, "br"),
    "大安森林公園": (664, 1252, "t"), "大安": (716, 1252, "tr"), "信義安和": (768, 1252, "t"),
    "台北101/世貿": (820, 1252, "b"), "象山": (872, 1252, "t"), "廣慈/奉天宮": (924, 1252, "b"),
    # 松山新店線
    "松山": (872, 1082, "t"), "南京三民": (820, 1082, "t"), "台北小巨蛋": (768, 1082, "b"), "南京復興": (716, 1082, "tl"),
    "松江南京": (612, 1082, "tr"), "北門": (451, 1086, "l"), "西門": (451, 1148, "tl"), "小南門": (451, 1228, "l"),
    "古亭": (560, 1304, "l"), "台電大樓": (600, 1344, "r"), "公館": (640, 1384, "r"), "萬隆": (680, 1424, "r"),
    "景美": (720, 1464, "r"), "大坪林": (747, 1509, "r"), "七張": (747, 1561, "r"), "新店區公所": (747, 1613, "r"),
    "新店": (747, 1665, "r"), "小碧潭": (691, 1561, "b"),
    # 中和新蘆線
    "南勢角": (560, 1512, "l"), "景安": (560, 1460, "tl"), "永安市場": (560, 1408, "l"), "頂溪": (560, 1356, "l"),
    "忠孝新生": (612, 1148, "tr"), "行天宮": (612, 1013, "r"), "中山國小": (577, 978, "t"), "大橋頭": (456, 978, "b"),
    "台北橋": (393, 978, "t"), "菜寮": (331, 978, "r"), "三重": (330, 1040, "tr"), "A2": (352, 1040, "b"), "先嗇宮": (330, 1092, "r"),
    "頭前庄": (330, 1144, "tr"), "新莊": (293, 1180, "r"), "輔大": (256, 1217, "r"), "丹鳳": (220, 1254, "r"),
    "迴龍": (199, 1297, "r"), "三重國小": (433, 949, "l"), "三和國中": (433, 897, "l"), "徐匯中學": (433, 845, "l"),
    "三民高中": (433, 793, "l"), "蘆洲": (433, 741, "l"),
    # 板南線
    "頂埔": (354, 1642, "r"), "LB01": (330, 1642, "b"), "永寧": (354, 1590, "l"), "土城": (354, 1538, "l"), "海山": (354, 1486, "l"),
    "亞東醫院": (354, 1434, "l"), "府中": (354, 1382, "l"), "板橋": (354, 1356, "l"), "Y16": (380, 1356, "r"), "新埔": (354, 1260, "r"),
    "江子翠": (354, 1205, "r"), "龍山寺": (400, 1148, "r"), "善導寺": (560, 1148, "b"), "忠孝復興": (716, 1148, "tr"),
    "忠孝敦化": (768, 1148, "b"), "國父紀念館": (820, 1148, "t"), "市政府": (872, 1148, "b"), "永春": (924, 1148, "b"),
    "後山埤": (976, 1148, "r"), "昆陽": (1006, 1126, "r"), "南港": (1006, 1074, "r"), "南港展覽館": (1006, 1022, "l"),
    # 文湖線
    "動物園": (909, 1489, "b"), "木柵": (857, 1489, "b"), "萬芳社區": (813, 1471, "l"), "萬芳醫院": (807, 1421, "r"),
    "辛亥": (807, 1369, "r"), "麟光": (803, 1321, "b"), "六張犁": (751, 1321, "b"), "科技大樓": (716, 1304, "l"),
    "中山國中": (716, 1030, "r"), "松山機場": (716, 978, "r"), "大直": (716, 926, "r"), "劍南路": (716, 874, "r"),
    "西湖": (753, 859, "t"), "港墘": (805, 859, "t"), "文德": (857, 859, "t"), "內湖": (909, 859, "t"),
    "大湖公園": (961, 859, "t"), "葫洲": (1006, 866, "r"), "東湖": (1006, 918, "r"), "南港軟體園區": (1006, 970, "l"),
    # 環狀線
    "十四張": (695, 1509, "t"), "K09": (695, 1542, "r"), "秀朗橋": (650, 1492, "l"), "景平": (612, 1460, "t"), "中和": (508, 1460, "l"),
    "橋和": (464, 1440, "r"), "中原": (427, 1403, "r"), "板新": (391, 1367, "r"), "新埔民生": (330, 1242, "l"),
    "幸福": (293, 1089, "r"), "新北產業園區": (262, 1058, "bl"), "A3": (244, 1040, "tl"),
    # 機場捷運(左邊一直往上)
    "新莊副都心": (207, 1003, "r"), "泰山": (170, 966, "r"), "泰山貴和": (134, 930, "r"), "體育大學": (97, 893, "r"),
    "長庚醫院": (60, 856, "r"), "林口": (23, 819, "r"), "山鼻": (-14, 782, "r"), "坑口": (-50, 746, "r"),
    "機場第一航廈": (-87, 709, "r"), "機場第二航廈": (-124, 672, "r"), "機場旅館": (-161, 635, "r"), "大園": (-197, 599, "r"),
    "橫山": (-234, 562, "r"), "領航": (-245, 514, "r"), "高鐵桃園站": (-245, 462, "r"), "桃園體育園區": (-245, 410, "r"),
    "興南": (-245, 358, "r"), "環北": (-245, 306, "r"), "老街溪": (-245, 254, "r"),
    # 淡海輕軌
    "竿蓁林": (416, 394, "b"), "淡金鄧公": (468, 394, "t"), "淡江大學": (520, 394, "b"), "淡金北新": (572, 394, "t"),
    "新市一路": (588, 357, "b"), "淡水行政中心": (588, 305, "r"), "濱海義山": (588, 253, "l"), "濱海沙崙": (588, 201, "t"),
    "淡海新市鎮": (640, 201, "b"), "崁頂": (692, 201, "t"), "台北海洋大學": (536, 201, "b"), "沙崙": (484, 201, "t"),
    "漁人碼頭": (432, 201, "b"),
    # 安坑輕軌
    "新和國小": (657, 1542, "l"), "陽光運動公園": (645, 1582, "l"), "安康": (645, 1634, "l"), "景文科大": (610, 1672, "r"),
    "耕莘安康院區": (570, 1699, "b"), "台北小城": (518, 1699, "t"), "玫瑰中國城": (466, 1699, "b"), "雙城": (414, 1699, "t"),
    # 三鶯線
    "媽祖田": (302, 1642, "b"), "長壽山": (250, 1642, "b"), "橫溪": (198, 1642, "b"), "龍埔": (146, 1642, "r"),
    "三峽": (94, 1642, "r"), "台北大學": (62, 1621, "r"), "鶯歌": (62, 1569, "r"), "陶瓷老街": (62, 1517, "r"),
    "國華": (62, 1465, "r"), "永吉公園": (62, 1413, "r"), "鶯桃福德": (62, 1361, "r"),
}
# 兩站之間的轉角(依路線的站序, 在這一站之後經過哪些點)
VIA = {
    "BR": {"BR02": [(831, 1489)], "BR03": [(807, 1465)], "BR05": [(807, 1321)], "BR07": [(716, 1321)], "BR15": [(716, 859)], "BR20": [(1006, 859)]},
    "R": {"R20": [(508, 594)], "R23": [(364, 594)]},
    "G": {"G04": [(747, 1491)], "G10": [(451, 1252)], "G13": [(451, 1082)]},
    "O": {"O09": [(612, 978)], "O14": [(330, 978)], "O17": [(301, 1172)], "O18": [(278, 1195)], "O20": [(199, 1275)]},
    "OL": {"O09": [(612, 978)], "O12": [(433, 978)]},
    "BL": {"BL09": [(354, 1194), (400, 1148)], "BL20": [(1006, 1148)]},
    "Y": {"Y08": [(667, 1509)], "Y09": [(617, 1460)], "Y12": [(484, 1460)], "Y16": [(330, 1305)], "Y18": [(330, 1126)]},
    "A": {"A1": [(400, 1040)], "A16": [(-245, 551)]},
    "V": {"V05": [(588, 394)]},
    "LB": {"LB06": [(62, 1642)]},
    "K": {"K04": [(583, 1699)], "K05": [(645, 1637)], "K07": [(645, 1542)]},
}
SHIFT_X = 140  # 讓最左邊(機場捷運)的站名也在畫面裡

# 路線圖上的河(畫在最底下, 一樣寬): 名字、經過的點(跟 SCHEMA 同一個座標)、名字放哪裡(文字的左下角)
# 示意而已: 位置不準, 但哪兩站之間過河要對(下面的 RIVER_CROSS 會檢查)
RIVERS = [
    ("淡水河", [(295, 60), (295, 600), (345, 650), (470, 650), (470, 944), (360, 1054), (360, 1145)], (238, 455)),
    ("基隆河", [(470, 900), (634, 900), (680, 946), (1220, 946)], (842, 936)),
    ("新店溪", [(360, 1145), (400, 1185), (400, 1290), (444, 1334), (560, 1334), (677, 1451), (677, 1700), (777, 1800)], (690, 1705)),
    ("大漢溪", [(360, 1145), (312, 1193), (312, 1230), (150, 1392), (150, 1560), (115, 1595), (30, 1595), (-175, 1800)], (162, 1485)),
    ("景美溪", [(677, 1482), (790, 1482), (838, 1530), (883, 1530), (883, 1440), (1220, 1440)], (930, 1432)),
]
# 每條河要剛好穿過這些相鄰的兩站之間(其他地方都不能穿過路線)
RIVER_CROSS = {
    "淡水河": {("大橋頭", "台北橋"), ("大橋頭", "三重國小"), ("台北車站", "三重")},
    "基隆河": {("劍潭", "圓山"), ("大直", "松山機場"), ("東湖", "南港軟體園區")},
    "新店溪": {("龍山寺", "江子翠"), ("古亭", "頂溪"), ("秀朗橋", "十四張"), ("十四張", "新和國小")},
    "大漢溪": {("頭前庄", "新埔民生"), ("台北大學", "鶯歌")},
    "景美溪": {("景美", "大坪林"), ("木柵", "動物園")},
}
RIVER_W = 11  # 河的寬度(跟 transit.js 一樣)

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
    return {"Jinwen University of Science and Technology": "Jinwen University", "Taipei main": "Taipei Main"}.get(s, s)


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
    """路線圖上的位置

    SCHEMA 是每個站大概的位置, 加上 VIA 的轉角就是線的形狀; 轉乘站、端點站照 SCHEMA 擺,
    兩個這種站之間的站沿著線平均分開(站距一樣); 站剛好落在轉角附近時就放在轉角上
    """
    missing = [n for n in stations if n not in SCHEMA]
    if missing:
        sys.exit(f"SCHEMA 裡沒有這些站: {missing}")
    name_of = {c: n for n, s in stations.items() for c in s["codes"]}
    pos = {n: (SCHEMA[n][0] + SHIFT_X, SCHEMA[n][1]) for n in stations}
    # 實際的軌道: 每一段(兩個相鄰的站)只算一次, 包含中間的轉角
    edges = {}
    for l in lines:
        if l.get("express"):
            continue
        v = VIA.get(l["id"], {})
        extra = set(v) - set(l["stops"][:-1])
        if extra:
            sys.exit(f"VIA {l['id']} 的站不對: {extra}")
        for a, b in zip(l["stops"], l["stops"][1:]):
            na, nb = name_of[a], name_of[b]
            key = frozenset((na, nb))
            if key not in edges:
                edges[key] = (na, nb, [(x + SHIFT_X, y) for x, y in v.get(a, [])])
    nbr = {}
    for na, nb, _ in edges.values():
        nbr.setdefault(na, []).append(nb)
        nbr.setdefault(nb, []).append(na)
    fixed = {n for n in stations if len(nbr.get(n, [])) != 2 or len(stations[n]["codes"]) > 1 or n in PIN}

    def seg_pts(a, b):
        na, nb, via = edges[frozenset((a, b))]
        return via if (na, nb) == (a, b) else via[::-1]

    final = {n: pos[n] for n in fixed}
    corners = {}  # frozenset(a, b) → (a, [轉角...])
    done = set()
    for start in sorted(fixed):
        for nxt in nbr.get(start, []):
            if frozenset((start, nxt)) in done:
                continue
            chain = [start]
            pts = [pos[start]]
            prev, cur = start, nxt
            while True:
                done.add(frozenset((prev, cur)))
                pts += seg_pts(prev, cur) + [pos[cur]]
                chain.append(cur)
                if cur in fixed:
                    break
                prev, cur = cur, next(x for x in nbr[cur] if x != prev)
            # 去掉一直線上的點, 剩下的就是轉角
            shape = [pts[0]]
            for k in range(1, len(pts) - 1):
                (x0, y0), (x1, y1), (x2, y2) = shape[-1], pts[k], pts[k + 1]
                if (x1, y1) == (x0, y0) or abs((x1 - x0) * (y2 - y1) - (y1 - y0) * (x2 - x1)) < 1e-6 and (x1 - x0) * (x2 - x1) + (y1 - y0) * (y2 - y1) > 0:
                    continue
                shape.append(pts[k])
            if shape[-1] != pts[-1]:
                shape.append(pts[-1])
            cum = [0.0]
            for (x0, y0), (x1, y1) in zip(shape, shape[1:]):
                cum.append(cum[-1] + math.hypot(x1 - x0, y1 - y0))
            total, n = cum[-1], len(chain) - 1
            at = [total * k / n for k in range(n + 1)]
            # 靠近轉角的站放到轉角上
            for k in range(1, n):
                near = min(range(1, len(shape) - 1), key=lambda m: abs(cum[m] - at[k]), default=None)
                if near is not None and abs(cum[near] - at[k]) < min(14, total / n / 4):
                    at[k] = cum[near]

            def point(d):
                m = max(0, min(len(shape) - 2, next((m for m in range(len(shape) - 1) if cum[m + 1] >= d), len(shape) - 2)))
                (x0, y0), (x1, y1) = shape[m], shape[m + 1]
                t = 0 if cum[m + 1] == cum[m] else (d - cum[m]) / (cum[m + 1] - cum[m])
                return (round(x0 + (x1 - x0) * t, 1), round(y0 + (y1 - y0) * t, 1))

            for k in range(1, n):
                final[chain[k]] = point(at[k])
            for k in range(n):
                inner = [list(shape[m]) for m in range(1, len(shape) - 1) if at[k] < cum[m] < at[k + 1]]
                corners[frozenset((chain[k], chain[k + 1]))] = (chain[k], inner)
    for n, s in stations.items():
        s["x"], s["y"] = final[n]
    for l in lines:
        l["via"] = []
        for a, b in zip(l["stops"], l["stops"][1:]):
            na, nb = name_of[a], name_of[b]
            c = corners.get(frozenset((na, nb)))
            l["via"].append([] if not c else c[1] if c[0] == na else c[1][::-1])
        if l.get("express"):
            l["via"] = [[] for _ in l["stops"][:-1]]
    rivers = [{"name": n, "pts": [[x + SHIFT_X, y] for x, y in pts], "at": [at[0] + SHIFT_X, at[1]]} for n, pts, at in RIVERS]
    check_rivers(stations, lines, name_of, rivers)
    links = [[(stations[x["a"]]["x"], stations[x["a"]]["y"]), (stations[x["b"]]["x"], stations[x["b"]]["y"])] for x in xfer_list(stations)]
    place_labels(stations, lines, name_of, rivers, links)
    return rivers


def xfer_list(stations):
    """XFERS → [{a, b, kind, min}](a、b 是站的 id)"""
    id_of = {c: n for n, s in stations.items() for c in s["codes"]}
    out = []
    for a, b, kind, m, *note in XFERS:
        if a not in id_of or b not in id_of or id_of[a] == id_of[b] or kind not in ("passage", "outside"):
            sys.exit(f"XFERS 不對: {a} {b}(要是兩個不同的車站)")
        out.append({"a": id_of[a], "b": id_of[b], "kind": kind, "min": m, **({"note": note[0]} if note else {})})
    return out


def _cross(p, q, a, b):
    """線段 pq 和 ab 有沒有交叉"""
    def side(o, s, t):
        return (s[0] - o[0]) * (t[1] - o[1]) - (s[1] - o[1]) * (t[0] - o[0])
    d1, d2, d3, d4 = side(a, b, p), side(a, b, q), side(p, q, a), side(p, q, b)
    return (d1 > 0) != (d2 > 0) and (d3 > 0) != (d4 > 0)


def _dist(pt, p, q):
    """點到線段的距離"""
    dx, dy = q[0] - p[0], q[1] - p[1]
    t = 0 if not dx and not dy else max(0, min(1, ((pt[0] - p[0]) * dx + (pt[1] - p[1]) * dy) / (dx * dx + dy * dy)))
    return math.hypot(pt[0] - p[0] - t * dx, pt[1] - p[1] - t * dy)


def check_rivers(stations, lines, name_of, rivers):
    """每條河只在 RIVER_CROSS 寫的兩站之間穿過路線, 也不能壓到車站"""
    tracks = {}
    for l in lines:
        if l.get("express"):
            continue
        for k, (a, b) in enumerate(zip(l["stops"], l["stops"][1:])):
            sa, sb = stations[name_of[a]], stations[name_of[b]]
            tracks[frozenset((sa["name"], sb["name"]))] = [(sa["x"], sa["y"])] + [tuple(p) for p in l["via"][k]] + [(sb["x"], sb["y"])]
    bad = []
    for r in rivers:
        segs = list(zip(r["pts"], r["pts"][1:]))
        got = {key for key, pts in tracks.items() if any(_cross(p, q, a, b) for p, q in segs for a, b in zip(pts, pts[1:]))}
        want = {frozenset(x) for x in RIVER_CROSS[r["name"]]}
        for key in got ^ want:
            bad.append(f"{r['name']} {'不該' if key in got else '沒有'}穿過 {'—'.join(sorted(key))}")
        for s in stations.values():
            d = min(_dist((s["x"], s["y"]), p, q) for p, q in segs)
            if d < RIVER_W / 2 + (8 if len(s["codes"]) > 1 else 6) + 2:
                bad.append(f"{r['name']} 太靠近 {s['name']}({d:.0f})")
    if bad:
        sys.exit("河的位置不對:\n  " + "\n  ".join(bad))


FONT = 14  # 站名字的大小; 跟 transit.js 一樣
ALT_FONT = 11  # 跟同名的站不是同一個車站的(SPLIT): 字小一點、灰色, 跟官方路網圖一樣
SIDES = ["r", "l", "t", "b", "tr", "tl", "br", "bl"]


def label_box(s, side):
    """站名佔的範圍(跟 transit.js 畫的位置一樣)"""
    f = ALT_FONT if s.get("alt") else FONT
    w = sum(f if re.match(r"[\u4e00-\u9fff]", ch) else 5 if ch == "/" else 8 for ch in s["name"])
    r = 8 if len(s["codes"]) > 1 else 6
    x, y = s["x"], s["y"]
    if side in ("l", "r"):
        x0 = x - r - 5 - w if side == "l" else x + r + 5
        return (x0, y - f / 2, x0 + w, y + f / 2)
    y0 = y - r - 3 - f if side[0] == "t" else y + r + 3
    x0 = x - w / 2 if len(side) == 1 else x - r * 0.4 - w if side[1] == "l" else x + r * 0.4
    return (x0, y0, x0 + w, y0 + f)


def box_pts(bx):
    """站名範圍裡的幾個點(檢查有沒有壓到河)"""
    return [(bx[0] + (bx[2] - bx[0]) * i / 4, bx[1] + (bx[3] - bx[1]) * j / 2) for i in range(5) for j in range(3)]


def place_labels(stations, lines, name_of, rivers=(), links=()):
    """站名放哪邊: 先照 SCHEMA 寫的, 會疊到線、別的站或站名就換一邊; 能不壓到河就不壓"""
    segs = []
    for l in lines:
        if l.get("express"):
            continue
        for k, (a, b) in enumerate(zip(l["stops"], l["stops"][1:])):
            sa, sb = stations[name_of[a]], stations[name_of[b]]
            pts = [(sa["x"], sa["y"])] + [tuple(p) for p in l["via"][k]] + [(sb["x"], sb["y"])]
            segs += list(zip(pts, pts[1:]))
    segs += [tuple(x) for x in links]  # 轉乘的連線也不要壓到

    def hits_seg(bx, p, q):
        n = max(2, int(math.hypot(q[0] - p[0], q[1] - p[1]) / 2))
        return any(bx[0] - 2 < p[0] + (q[0] - p[0]) * k / n < bx[2] + 2 and bx[1] - 2 < p[1] + (q[1] - p[1]) * k / n < bx[3] + 2 for k in range(n + 1))

    def overlap(a, b, m=3):
        return a[0] < b[2] + m and b[0] < a[2] + m and a[1] < b[3] + m and b[1] < a[3] + m

    placed = {}
    # 轉乘站先排(比較擠), 再照 SCHEMA 的順序
    order = sorted(stations, key=lambda n: len(stations[n]["codes"]) == 1)
    for n in order:
        s = stations[n]
        want = SCHEMA[n][2]
        best = None
        for side in [want] + [x for x in SIDES if x != want]:
            bx = label_box(s, side)
            near = [q for q in segs if min(q[0][0], q[1][0]) < bx[2] + 3 and max(q[0][0], q[1][0]) > bx[0] - 3 and min(q[0][1], q[1][1]) < bx[3] + 3 and max(q[0][1], q[1][1]) > bx[1] - 3]
            cost = 10 * sum(hits_seg(bx, p, q) for p, q in near)
            cost += 10 * sum(overlap(bx, (o["x"] - 9, o["y"] - 9, o["x"] + 9, o["y"] + 9), 0) for o in stations.values())
            cost += 30 * sum(overlap(bx, b) for b in placed.values())
            cost += 4 * any(_dist(c, p, q) < RIVER_W / 2 + 1 for r in rivers for p, q in zip(r["pts"], r["pts"][1:]) for c in box_pts(bx))
            cost += 0 if side == want else 1 if len(side) == len(want) else 2
            if best is None or cost < best[0]:
                best = (cost, side, bx)
        s["lp"] = best[1]
        placed[n] = best[2]


def relayout():
    """只重排路線圖(不用上網): python3 -I utils/transit-data.py --layout"""
    d = json.loads(OUT.read_text())
    stations = {s["id"]: s for s in d["stations"]}
    d["rivers"] = layout(stations, d["lines"])
    d["xfers"] = xfer_list(stations)
    OUT.write_text(json.dumps(d, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(f"重排了 {len(stations)} 個車站 → {OUT}")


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
            sid = code if code in SPLIT else nm
            s = stations.setdefault(sid, {"id": sid, "name": nm, "en": en_name(it["en"]), "codes": [], "pts": []})
            if sid in SPLIT:
                s["alt"] = True  # 跟同名的站不是同一個車站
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
    rivers = layout(stations, lines)  # lat / lng 留著: 「最近的站」要用
    out = {
        "source": "車站位置、英文站名: Wikidata(CC0); 台北捷運票價: 臺北大眾捷運股份有限公司(政府資料開放授權); 行車時間為估計值",
        "trtc": fare_table(fares, stations),
        "stations": sorted(stations.values(), key=lambda s: s["codes"][0]),
        "lines": lines,
        "rivers": rivers,
        "xfers": xfer_list(stations),
    }
    OUT.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(f"{len(stations)} 個車站, {len(lines)} 條路線 → {OUT}")


if __name__ == "__main__":
    relayout() if "--layout" in sys.argv else main()
