# 台股期貨 V4 雲端即時推播機器人（個股期貨日K ＋ 小台指 15m）

免費使用 **GitHub Actions** 在雲端背景自動掃描臺灣期貨交易所即時行情，觸發起爆訊號立即推播到你的手機 **Discord** 與 **Telegram**（關掉電腦／瀏覽器也會自動跑，零伺服器費用、不消耗 Netlify 額度）。

- 個股期貨日 K 動態掃描站：https://tw-ssf-scanner.netlify.app
- 小台指 15 分 K 掃描站：https://tw-mxf-scanner.netlify.app

---

## 排程時機（台北時間 UTC+8）

- **個股期貨日 K（動態前 25 大成交量 ＋ 自選股期代碼）**：
  - 週一～五 **08:55–13:35 每 15 分鐘**自動掃描，出現新 5/5 起爆訊號立即推播（含進場價、初始停損、3R 目標與買賣價差警示）
  - 每日 **13:15 尾盤確認**固定推播當日完整彙整（即使無訊號也會回報「維持空手觀望」）
- **小台指 / 微台指 / 大台指 15 分 K**：
  - 週一～五 **日盤 08:50–13:45 每 15 分鐘**掃描 ＋ **13:15 尾盤確認**
  - 週一～五 **夜盤 15:00–次日 05:00 每 15 分鐘**掃描（可在 Variables 關閉）
- 內建 **72 小時去重快取**（GitHub Actions Cache），同一訊號不重複洗版。

---

## 3 步驟快速啟用（約 2 分鐘）

### 步驟 1：填入推播密鑰（Secrets）

前往本儲存庫的 **Secrets 設定頁**：  
👉 `https://github.com/chienchihliu0508-design/tw-futures-alert-bot/settings/secrets/actions`

點右上角 **New repository secret**，依需求新增以下密鑰（Discord 與 Telegram 可擇一或同時填）：

| Secret 名稱 | 說明 | 取得方式 |
| :--- | :--- | :--- |
| `DISCORD_WEBHOOK_URL` | Discord 頻道 Webhook 網址 | Discord 私人伺服器 → 頻道設定 → 整合 → Webhook → 新 Webhook → 複製網址 |
| `TELEGRAM_BOT_TOKEN` | Telegram 機器人 Token | 找 `@BotFather` 輸入 `/newbot` 取得，並**務必點開機器人按 `/start`** |
| `TELEGRAM_CHAT_ID` | 你的 Telegram Chat ID | 找 `@userinfobot` 按 Start 即可看到純數字 `Id` |

> 🔒 所有密鑰皆由 GitHub 加密保存，不會出現在程式碼或公開日誌中。

---

### 步驟 2（選填）：自訂自選股期清單與監控選項（Variables）

如需加入你的自選股期代碼或調整參數，可到同頁面的 **Variables** 分頁新增（不設就全部使用最佳預設值）：

| Variable 名稱 | 預設值 | 說明 |
| :--- | :--- | :--- |
| `SSF_CUSTOM_TICKERS` | *(空)* | 自選股期代碼，逗號分隔（支援 4 碼股號或期貨代碼，例：`2345,3037,OPF`） |
| `SSF_MODE` | `dynamic` | `dynamic`（動態前 25 大）或 `core`（核心 15 檔） |
| `SSF_PRESET` | `v4_freq` | `v4_freq` / `v4_strict` / `v4_long` |
| `MXF_MARKET` | `mxf` | `mxf`（小台指）/ `tmf`（微台指）/ `txf`（大台指） |
| `MXF_PRESET` | `v4` | `v4` / `v3` / `v2` |
| `MXF_INCLUDE_NIGHT` | `true` | `true` 監控夜盤、`false` 僅監控日盤 |
| `NOTIFY_WATCH` | `true` | `true` 同時推播「波動壓縮蓄勢」觀察 |
| `NOTIFY_CLOSE_SUMMARY` | `true` | `true` 每日 13:15 固定發送尾盤確認摘要 |
| `ENABLE_SSF` / `ENABLE_MXF` | `true` | 可個別開關個股期貨或小台指推播 |
| `ENABLE_DIV` | `true` | 開關「微台指背離子倉（60m RSI Immediate 2R ＋ 30m OBV 頸線突破）」定時掃描 |
| `DIV_MARKET` | `tmf` | 背離子倉契約別（預設 `tmf` 微台指，亦可設 `mxf` / `txf`） |
| `DIV_ENGINES` | `rsi60,obv30` | `rsi60,obv30`（雙引擎 `Bal_TMF60`：0.5%R / 35%上限）或 `rsi60`（極簡單引擎 `Bal_TMF50`：0.75%R / 40%上限） |
| `DIV_NOTIFY_WATCH` | `true` | `true` 在 30m OBV 確認底背離後推播「頸線 Stop-Buy 待突破」提醒 |
| `ACCOUNT_CAPITAL_NTD` | `1400000` | 帳戶本金（NT$），自動換算含費稅滑價（TMF 9.2pt）之建議口數與 0 口風控鎖 |

### Discord 斜線指令
- `/q <名稱或代號>`：個股期貨或指數期貨統一速查
- `/ssf <代號>`：個股／ETF 期貨日 K V4 查詢
- `/mxf [mxf|tmf|txf]`：台指 15m V4 查詢
- **`/div [tmf|mxf|txf] [engine]`**：即時查詢 **60m RSI(14) 底背離 2R** 與 **30m OBV 頸線突破 Trail** 狀態、停損 `p0`、OCO `+2R` 目標與 NT$140 萬建議微台口數

---

### 步驟 3：一鍵測試手機有沒有收到通知

1. 前往本儲存庫的 **Actions** 分頁 → 點左側 **TW Futures V4 Alert Scanner (Manual Test / Backup)**
2. 點右側 **Run workflow** → 選擇：
   - `test`：立即發送一則「連線測試成功」卡片到你的 Discord / Telegram
   - `summary_now`：立刻執行一次即時掃描並把個股期貨＋小台指＋微台背離盤況推到手機
   - `div_now`：單獨立即推播微台背離子倉即時盤況（本地亦可執行 `npm run div-dry` 乾跑檢視）
3. 手機跳出通知就代表全部設定完成，之後每 15 分鐘與 13:15 都會自動在雲端執行（Cloudflare Workers Cron）。

