# cng6
Controller Next Generation Six

## 目錄

| 位置 | 內容 | Git |
|---|---|---|
| `src/` | 程式碼(Rust; 網頁在 `src/plugins/web/assets/`) | ✓ |
| `utils/` | 管理腳本: `build.sh` 編譯、`cng6.sh` 在 tmux 執行與自動重啟、`tls-renew.sh` 續約憑證、`backup.sh` 用 restic 加密備份 `data/`、`settings.conf`、`library/` 到另一台機器、`claude-statusline.sh` 把 Claude Code 額度送給 cng6、`transit-data.py` 產生台北交通的車站資料(Wikidata)、`ulanzi/` Ulanzi 按鍵 plugin: Claude 額度、天氣、世界時間(`ulanzi/install.sh` 安裝) | ✓ |
| `startup.cng` | 啟動時執行的指令 | ✓ |
| `settings.conf` | 這台機器的設定(`settings set` 寫入) | ✗ |
| `data/` | 程式產生的資料: 記錄、快取、帳號密碼、金鑰、憑證 | ✗ |
| `library/` | 自己的內容: `music/`、`photos/`、`books/`、`wallpapers/`、`notebook/`、`drop/`(各自可用 `*.dir` 設定改位置) | ✗ |
| `library/shared/` | 共用資料夾: 在 cluster 的機器之間同步(每台一份, 兩邊都改了會另存衝突版本); 筆記裡顯示成「共用/」(`notes.shared_dir` 可改位置) | ✗ |

舊版把資料都放在根目錄, 啟動時會自動搬到 `data/`、`library/`(見 `src/paths.rs`)。

## 編譯與執行

```sh
utils/build.sh            # 編譯(低優先權、限制記憶體)
utils/build.sh test       # 測試
utils/cng6.sh start       # 在背景(tmux session "cng6")執行; restart 指令會重新編譯並重啟
```

版本號在 `Cargo.toml`(major.minor.patch), cluster 頁面會顯示每台的版本。
