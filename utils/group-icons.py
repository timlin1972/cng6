#!/usr/bin/env python3
"""產生 Dock 群組用的圖示庫: src/plugins/web/assets/desktop-group-icons.js

- 圖示來自 Lucide(https://lucide.dev, ISC 授權), 跟 App 的圖示一樣是 24×24、線寬 2 的線條圖
- 只挑適合當「主題」的幾百個(工作、理財、娛樂、旅行……), 寫在下面的 PICK: 圖示名稱 → 中文關鍵字
  中文關鍵字給「挑圖示」的搜尋和沒有 AI 時依群組名稱猜圖示用; 英文用 Lucide 的 tags
- 要加圖示就改 PICK 再執行(會從 npm 下載 lucide-static):
    python3 -I utils/group-icons.py
"""

import io
import json
import os
import tarfile
import urllib.request

VERSION = "1.96.0"
URL = f"https://registry.npmjs.org/lucide-static/-/lucide-static-{VERSION}.tgz"
OUT = os.path.join(os.path.dirname(__file__), "..", "src", "plugins", "web", "assets", "desktop-group-icons.js")

PICK = {
    # 工作、地方
    "briefcase": "工作 公司 上班 公事 職場 業務 辦公",
    "building": "公司 大樓 辦公室 企業 商業",
    "building-complex": "社區 園區 建築 不動產",
    "factory": "工廠 製造 生產 產線 工業",
    "landmark": "銀行 政府 機關 法律 稅",
    "store": "商店 店 購物 店家 零售",
    "warehouse": "倉庫 庫存 物流 存貨",
    "school": "學校 校園 上學 國小 國中 高中",
    "university": "大學 學院 學術 研究所",
    "hospital": "醫院 診所 看病 醫療",
    "church": "教會 宗教 信仰 廟 拜拜",
    "house": "家 家裡 居家 住家 房子 生活",
    "house-heart": "家人 家庭 溫馨 家",
    "hotel": "飯店 旅館 住宿 民宿",
    "tent": "露營 戶外 野營",
    "castle": "城堡 樂園 童話",
    # 錢
    "wallet": "錢包 理財 財務 花費 錢 記帳 金錢",
    "credit-card": "信用卡 刷卡 付款 支付 帳單 卡",
    "banknote": "鈔票 現金 錢 薪水 收入",
    "coins": "硬幣 零錢 錢 理財",
    "piggy-bank": "存錢 儲蓄 存款 小豬 撲滿",
    "receipt": "收據 發票 帳單 報帳 記帳",
    "chart-line": "股票 股市 投資 走勢 行情 圖表",
    "chart-pie": "統計 報表 比例 分析 資產配置",
    "chart-column": "報表 數據 統計 圖表 分析",
    "trending-up": "投資 成長 上漲 股票 業績",
    "trending-down": "下跌 虧損",
    "calculator": "計算 計算機 會計 數學 算帳",
    "percent": "折扣 利率 百分比 優惠",
    "badge-dollar-sign": "價格 費用 美元 收費",
    "hand-coins": "付款 捐款 薪資 給錢",
    "gem": "珠寶 寶石 收藏 珍貴 鑽石",
    # 時間
    "calendar": "行事曆 日曆 日程 行程 排程",
    "calendar-days": "月曆 日期 計畫",
    "clock": "時間 時鐘 鐘",
    "alarm-clock": "鬧鐘 提醒 起床",
    "timer": "計時 碼錶 倒數 番茄鐘",
    "hourglass": "沙漏 等待 時間",
    "watch": "手錶 穿戴",
    # 溝通、人
    "mail": "郵件 信 信件 電子郵件 email",
    "inbox": "收件匣 收件 待處理",
    "send": "傳送 寄送 發送",
    "message-circle": "訊息 聊天 對話 留言",
    "messages-square": "通訊 聊天室 群聊 社群 溝通",
    "phone": "電話 通話 聯絡",
    "contact": "聯絡人 通訊錄 名片",
    "users": "團隊 成員 朋友 群組 社群 人",
    "user": "個人 自己 帳號 我",
    "users-round": "家人 小組 社團",
    "handshake": "合作 夥伴 客戶 業務 交易",
    "heart-handshake": "志工 公益 關懷 慈善",
    "baby": "寶寶 小孩 嬰兒 育兒 親子",
    # 學習
    "book": "書 書籍 閱讀 讀書",
    "book-open": "閱讀 學習 課本 小說 電子書",
    "library": "圖書館 書櫃 藏書 文獻",
    "notebook": "筆記本 筆記 手帳",
    "notebook-pen": "筆記 寫作 日記 記錄",
    "graduation-cap": "學習 教育 畢業 課程 進修 考試",
    "backpack": "書包 上學 背包",
    "pencil": "寫字 編輯 鉛筆 作業",
    "pen-tool": "設計 繪圖 向量",
    "highlighter": "重點 螢光筆 複習",
    "languages": "語言 翻譯 英文 外語 日文",
    "brain": "思考 腦 知識 智慧 AI 學習",
    "lightbulb": "點子 想法 靈感 創意 idea",
    # 文件
    "file-text": "文件 檔案 文書 報告 文檔",
    "files": "文件 資料 檔案",
    "folder": "資料夾 檔案 文件",
    "folder-open": "資料夾 開啟 專案",
    "archive": "封存 歸檔 備份 存檔",
    "clipboard-list": "清單 檢查表 待辦 任務",
    "list-todo": "待辦 任務 清單 todo 事項",
    "list-checks": "清單 檢查 完成 核對",
    "square-check-big": "完成 打勾 任務",
    "sticky-note": "便條 便利貼 備忘 筆記",
    "scroll": "卷軸 文獻 歷史 古",
    "newspaper": "新聞 報紙 資訊 頭條 早報",
    "printer": "列印 印表機 輸出",
    "scan-line": "掃描 條碼 QR",
    # 影音
    "camera": "相機 攝影 拍照 照相",
    "image": "圖片 照片 相片",
    "images": "相簿 照片 圖庫 回憶",
    "film": "電影 影片 底片",
    "video": "影片 錄影 視訊 影音",
    "clapperboard": "電影 拍片 影視 劇",
    "tv": "電視 追劇 節目 串流",
    "eighth-note": "音樂 歌 歌曲 音符",
    "headphones": "耳機 音樂 聽歌 音訊",
    "radio": "收音機 廣播 電台",
    "mic": "麥克風 錄音 唱歌 Podcast 播客",
    "mic-vocal": "唱歌 KTV 歌手",
    "disc-3": "唱片 光碟 專輯 CD",
    "guitar": "吉他 樂器 樂團 彈奏",
    "piano": "鋼琴 樂器 琴",
    "drum": "鼓 打擊 樂器",
    "popcorn": "爆米花 看電影 娛樂 影城",
    # 遊戲
    "gamepad-2": "遊戲 電玩 玩 娛樂 game",
    "dice-5": "骰子 桌遊 運氣",
    "puzzle": "拼圖 外掛 擴充 益智",
    "trophy": "獎盃 冠軍 比賽 成就",
    "medal": "獎牌 比賽 運動",
    "award": "獎 獎項 認證 榮譽",
    "target": "目標 計畫 專注 重點",
    "joystick": "搖桿 電玩 街機",
    "swords": "對戰 戰鬥 競賽",
    # 電腦
    "code": "程式 開發 寫程式 coding 代碼",
    "terminal": "終端機 命令列 指令 系統",
    "cpu": "處理器 硬體 晶片 半導體 電腦",
    "microchip": "晶片 半導體 IC 電子",
    "server": "伺服器 主機 機房 系統",
    "database": "資料庫 資料 數據",
    "hard-drive": "硬碟 儲存 備份",
    "monitor": "電腦 螢幕 桌機",
    "laptop": "筆電 電腦 筆記型",
    "smartphone": "手機 行動 App",
    "tablet": "平板",
    "keyboard": "鍵盤 打字 輸入",
    "router": "路由器 網路 網通",
    "wifi": "無線 網路 Wi-Fi",
    "cloud": "雲端 雲",
    "globe": "網路 網站 國際 世界 全球 上網",
    "network": "網路 拓撲 連線 架構",
    "bot": "機器人 AI 自動化 助理",
    "circuit-board": "電路 電子 硬體 嵌入式",
    "binary": "二進位 資料 數位",
    "bug": "除錯 bug 測試 蟲",
    "git-branch": "版本 git 分支 開發",
    # 工具、創作
    "settings": "設定 系統 管理 工具 調整",
    "wrench": "工具 維修 修理 維護",
    "hammer": "工具 修繕 DIY 施工",
    "drill": "電鑽 DIY 裝修",
    "paintbrush": "繪畫 油漆 美術 畫",
    "palette": "調色盤 設計 藝術 美術 色彩 創作",
    "brush": "刷子 繪圖 化妝",
    "scissors": "剪刀 剪輯 手作 美髮",
    "ruler": "尺 測量 量",
    "shapes": "形狀 設計 幾何",
    "pen-line": "簽名 書寫 編輯",
    # 天氣、自然
    "sun": "太陽 天氣 晴天 白天 夏天",
    "moon": "月亮 晚上 夜 睡眠",
    "cloud-sun": "天氣 氣象 晴時多雲",
    "cloud-rain": "下雨 雨 天氣",
    "snowflake": "雪 冬天 冷 滑雪",
    "umbrella": "雨傘 保險 雨天",
    "thermometer": "溫度 體溫 氣溫",
    "wind": "風 颱風 空氣",
    "rainbow": "彩虹 繽紛 快樂",
    "leaf": "葉子 環保 自然 綠色 植物",
    "tree-pine": "樹 森林 聖誕 自然",
    "trees": "森林 公園 戶外 自然",
    "tree-palm": "椰子樹 海島 度假 海灘",
    "flower": "花 花園 園藝",
    "flower-2": "花 美麗 春天",
    "sprout": "發芽 成長 種植 園藝 新手",
    "mountain": "山 登山 爬山 戶外",
    "mountain-snow": "雪山 高山 登山",
    "waves-horizontal": "海 海浪 水 衝浪 游泳",
    # 動物
    "dog": "狗 寵物 毛小孩 狗狗",
    "cat": "貓 寵物 貓咪 毛小孩",
    "fish": "魚 釣魚 海鮮 水族",
    "bird": "鳥 賞鳥 推特",
    "rabbit": "兔子 寵物",
    "squirrel": "松鼠 動物",
    "turtle": "烏龜 慢",
    "paw-print": "寵物 動物 腳印 毛小孩",
    # 交通、旅行
    "car": "車 汽車 開車 交通 停車",
    "bus": "公車 巴士 客運 通勤",
    "train-front": "火車 捷運 高鐵 台鐵 交通 通勤",
    "tram-front": "電車 輕軌",
    "plane": "飛機 旅行 出國 機票 旅遊 航空",
    "ship": "船 郵輪 航運 海運",
    "sailboat": "帆船 航海",
    "motorbike": "機車 摩托車 騎車",
    "truck": "貨車 物流 運輸 搬家 宅配",
    "rocket": "火箭 太空 啟動 新創 加速",
    "fuel": "加油 油 汽油",
    "map": "地圖 旅遊 地理",
    "map-pin": "地點 位置 景點 打卡",
    "compass": "指南針 探索 方向 導航",
    "navigation": "導航 定位 GPS",
    "route": "路線 行程 路徑 交通",
    "luggage": "行李 旅行 出差 旅遊",
    "ticket": "票 門票 票券 活動 演唱會",
    # 吃
    "utensils": "吃 美食 餐廳 食物 吃飯 料理",
    "utensils-crossed": "餐廳 外食 用餐",
    "coffee": "咖啡 下午茶 早餐 休息",
    "cup-soda": "飲料 手搖 汽水",
    "wine": "紅酒 酒 品酒",
    "beer": "啤酒 酒 喝酒 聚會",
    "pizza": "披薩 外送 速食",
    "sandwich": "三明治 早餐 午餐",
    "salad": "沙拉 健康 減肥 飲食",
    "apple": "蘋果 水果 健康",
    "carrot": "紅蘿蔔 蔬菜 菜",
    "cake": "蛋糕 生日 甜點 慶祝",
    "cookie": "餅乾 點心 零食",
    "ice-cream-cone": "冰淇淋 甜點 夏天",
    "egg": "蛋 早餐",
    "croissant": "麵包 烘焙 早餐",
    "soup": "湯 料理 熱食",
    "chef-hat": "廚師 料理 烹飪 做菜 食譜",
    "cooking-pot": "煮飯 下廚 鍋 食譜 料理",
    # 購物
    "shopping-cart": "購物 買東西 購物車 採買 網購",
    "shopping-bag": "購物 逛街 買",
    "package": "包裹 快遞 物流 收貨 貨",
    "gift": "禮物 生日 送禮 節日",
    "tag": "標籤 價格 分類 特價",
    # 健康、運動
    "heart": "愛 喜歡 收藏 心 最愛",
    "heart-pulse": "健康 心跳 醫療 身體",
    "activity": "活動 健康 運動 監控 狀態",
    "stethoscope": "醫生 醫療 看病 健檢",
    "pill": "藥 吃藥 藥物 保健",
    "syringe": "打針 疫苗 注射",
    "dumbbell": "健身 運動 重訓 鍛鍊",
    "footprints": "走路 散步 步數 足跡",
    # 安全、其他
    "shield": "安全 防護 保險 保護",
    "shield-check": "安全 認證 驗證 資安",
    "lock": "鎖 隱私 密碼 私人 保密",
    "key": "鑰匙 密碼 金鑰 權限",
    "fingerprint-pattern": "指紋 身分 驗證",
    "eye": "看 觀察 監看 瀏覽",
    "bell": "通知 提醒 鈴",
    "flag": "旗子 目標 國家 標記",
    "bookmark": "書籤 收藏 稍後閱讀",
    "star": "星星 最愛 常用 收藏 精選",
    "sparkles": "特別 新 魔法 亮點 精選",
    "zap": "快速 閃電 電 能源",
    "flame": "火 熱門 火熱 熱",
    "droplet": "水 水滴 水費",
    "plug": "插頭 電 電費 外掛",
    "lamp": "燈 檯燈 照明",
    "sofa": "沙發 客廳 家具 休閒 放鬆",
    "bed": "床 睡覺 睡眠 休息 臥室",
    "bath": "浴室 洗澡 泡澡",
    "armchair": "椅子 家具 休息",
    "washing-machine": "洗衣 家事 家電",
    "refrigerator": "冰箱 家電 食材",
    "face-slightly-smiling": "笑 開心 心情 快樂",
    "party-popper": "派對 慶祝 活動 節慶",
    "crown": "皇冠 重要 VIP 王",
    "glasses": "眼鏡 閱讀 文青",
    "shirt": "衣服 穿搭 服裝 時尚",
    "rss": "訂閱 RSS 部落格 新聞",
    "anchor": "錨 港口 海",
    "atom": "原子 科學 物理 化學",
    "feather": "羽毛 輕 寫作 文學",
    "infinity": "無限 永遠 循環",
    "orbit": "軌道 太空 宇宙",
    "telescope": "望遠鏡 天文 觀星",
    "microscope": "顯微鏡 科學 實驗 研究",
    "flask-conical": "實驗 化學 科學 實驗室",
    "dna": "基因 生物 醫學",
    "magnet": "磁鐵 吸引",
}


def main():
    raw = urllib.request.urlopen(URL, timeout=60).read()
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as tar:

        def read(name):
            return json.load(tar.extractfile(f"package/{name}"))

        nodes, tags = read("icon-nodes.json"), read("tags.json")
        lic = tar.extractfile("package/LICENSE").read().decode().strip()
    out = {}
    for name, zh in PICK.items():
        if name not in nodes:
            raise SystemExit(f"Lucide {VERSION} 沒有 {name}")
        svg = "".join(
            f"<{tag} " + " ".join(f'{k}="{v}"' for k, v in attrs.items() if k != "key") + "/>"
            for tag, attrs in nodes[name]
        )
        out[name] = [svg, zh, " ".join(tags.get(name, []))]
    with open(OUT, "w", encoding="utf-8") as f:
        f.write("// 由 utils/group-icons.py 產生, 不要手改\n")
        f.write(f"// 圖示: Lucide v{VERSION} (https://lucide.dev), 授權如下\n//\n")
        f.write("".join(f"// {line}".rstrip() + "\n" for line in lic.split("\n")) + "//\n")
        f.write("// [SVG 內容, 中文關鍵字, 英文 tags]\n")
        f.write("const GROUP_ICONS = {\n")
        for name, v in out.items():
            f.write(f"  {json.dumps(name)}: {json.dumps(v, ensure_ascii=False)},\n")
        f.write("};\n")
    print(f"{len(out)} 個圖示 → {os.path.normpath(OUT)}")


if __name__ == "__main__":
    main()
