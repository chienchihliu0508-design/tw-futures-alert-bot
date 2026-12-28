# 🤖 FTMO MT5 全自動交易機器人安裝與驗證指南（`FTMO_Dual4H_v3.mq5`）

本 EA 為 10 年跨全球嚴格回測（2017–2026，747 萬筆分 K＋2x 滑價壓測＋`CI95 > 0`）唯二全數通過 5 關鐵門之海外波段引擎的 **MT5 原生全自動執行版**：

- **預設主力模型（`MODEL_2A_BREAKOUT_3ATR`）**：嚴格因果前一日 `D1 Close > D1 MA60`（僅多）→ `H4` 收盤突破前 20K 高點於次根 `H4` 開盤做多 → 進場同步掛 `2.0×ATR14` 硬停損 → `3.0×ATR14` 吊燈追蹤上移或 `H4` 收破前 20K 低點平倉。
- **選配次選模型（`MODEL_2B_PURE_MA60`）**：`H4` 收盤站上 `H4 MA60` 做多，初始損 `min(2.0×ATR14, 3%)`，收破 `H4 MA60` 平倉。（⚠️ **鐵律：1 張 FTMO 帳號只跑 1 套模型，切勿在同張帳號同時掛 `2A` 與 `2B`！**）

---

## 一、FTMO 2026 合規安全氣囊（已寫死在程式內）

1. **嚴格單筆風險控管（預設 `0.50%`）**：動態讀取券商 `Contract Size / Tick Size / Tick Value`，一律無條件捨去（Floor）至最小手數步長，實際風險絕不超過 `0.50%`（遠低於 FTMO `1%` 單一交易想法紅線），且程式強制拒絕 `InpRiskPct > 1.0%`。
2. **單日回撤熔斷（預設 `-2.50%`）**：於伺服器每日 `00:00` 重置基準並寫入全域變數（重開機不遺失），單日回撤觸及 `-2.5%` 立即停止開新倉（遠離 FTMO `-5%` 日限損）。
3. **總回撤熔斷（預設 `-7.00%`）**：相對初始資金 `InpInitialAccountBal` 回撤達 `-7%` 停止開新倉（遠離 FTMO `-10%` 靜態總損）。
4. **週五收盤前 2 小時禁開新倉（Gap Trading 保護）**：伺服器時間週五 `21:45` 後（休市 `23:50` 前約 2 小時）自動鎖定不開新倉；已持有部位則正常追蹤管理。
5. **零重繪 ＋ 零伺服器濫發**：每根 `H4` 收盤僅執行一次；吊燈止損僅在優於原 SL 至少 `50` 點時才送出修改；開機首根若已在中途趨勢內會自動略過不追高（`InpSkipInitialMidTrend = true`）。

---

## 二、5 分鐘安裝與編譯教學（Windows 電腦版 MT5）

> ⚠️ **注意**：瀏覽器「MT5 網頁版」無法運行 EA，請務必使用 Windows 桌面版 MetaTrader 5（免費）。

1. **安裝並登入電腦版 MT5**：
   - 登入 FTMO 會員後台（Client Area）→ 左側 **`Downloads`** 下載並安裝 **MetaTrader 5**。
   - 開啟 MT5 → `檔案` → `登入到交易帳戶` → 輸入你的 FTMO Free Trial **Login、Password**，伺服器選 **`FTMO-Demo`**。
2. **放入並編譯 EA 程式碼**：
   - 在 MT5 左上角點 **`檔案` → `打開數據文件夾（Open Data Folder）`**。
   - 依序進入 **`MQL5` → `Experts`** 資料夾，把本檔案 **`FTMO_Dual4H_v3.mq5`** 複製貼進去。
   - 回到 MT5，按下鍵盤 **`F4`** 開啟 MetaEditor → 左側展開 `Experts` 雙擊打開 `FTMO_Dual4H_v3.mq5` → 按下 **`F7`（編譯 / Compile）**。
   - 確認最下方訊息出現 **`0 errors, 0 warnings`** 即編譯成功！
3. **掛載到 `US100.cash` 與 `XAUUSD` 兩張圖表**：
   - 確認 MT5 頂部工具列的 **`算法交易（Algo Trading）`** 按鈕已點亮為 **綠色播放圖示 ▶️**。
   - 分別打開 **`US100.cash`（`H4`）** 與 **`XAUUSD`（`H4`）** 兩張圖表。
   - 從左側導航欄展開 **`EA 交易`**，將 **`FTMO_Dual4H_v3`** 分別拖曳到這兩張圖表上：
     - 在 **`常用（Common）`** 分頁勾選 **`允許算法交易（Allow Algo Trading）`**。
     - 在 **`輸入（Inputs）`** 分頁確認預設值：
       - `InpModel = MODEL_2A_BREAKOUT_3ATR`
       - `InpRiskPct = 0.50`
       - `InpInitialAccountBal = 100000.0`
       - `InpMagicNumber = 30202601`（兩張圖用同一個 Magic 沒問題，系統以「商品＋Magic」獨立管理）
   - 點擊「確定」後，確認兩張圖表右上角出現 **藍色帽子圖示**，且左上角 HUD 顯示 **`AutoTrading: ON`** 與 `D1 Filter` / `Next Size` 數字即大功告成！

---

## 三、上線前必跑一次：MT5 原生回測驗收（含 FTMO 真實點差與 Swap！）

掛實盤／模擬前，強烈建議先按 **`Ctrl + R`** 打開 MT5 內建的 **策略測試（Strategy Tester）** 親自驗收程式碼：
1. 選擇 `Single` → EA 選 **`FTMO_Dual4H_v3`**。
2. 商品分別測 **`US100.cash`** 與 **`XAUUSD`**，週期選 **`H4`**，模型選 **`1 minute OHLC`** 或 **`Every tick`**，初始資金 **`100000 USD`**，日期選過去 2～5 年。
3. 點擊開始即可直接看到扣除 FTMO 真實點差與隔夜 Swap 後的淨值曲線與每筆下單明細，確認 0 報錯、手數與止損完全照規則執行！

---

## 四、未來真錢考關與 VPS 注意事項

- **VPS 機房位置**：FTMO 2026 規定**嚴禁從美國 IP / 美國機房 VPS 登入 MT5**；未來租用 24 小時雲端 VPS 請選擇 **東京、新加坡、法蘭克福或倫敦** 機房。
- **與 Discord 警報機器人雙重核對**：建議同時保留 GitHub Actions 的 Discord 推播（`v3-verified-alerts.yml`）。由於 FTMO MT5 伺服器以 `GMT+2/+3`（美東 `17:00` 換日）切 4H K 棒，與 CME Globex `18:00 EST` 基準差 1 小時，少數邊緣突破 K 棒可能提早或晚 1 根觸發，屬正常現象；每週五核對一次成交紀錄與滑價即可。
