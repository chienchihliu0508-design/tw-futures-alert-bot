# v3.0 雙核心實證推播引擎（10 年 5/5 PASS：台灣日線 MA60 ＋ 海外 Dual 4H MNQ/MGC）

本模組（`.github/workflows/v3-verified-alerts.yml` ＋ `src/run-v3-alerts.mjs`）專注執行經 **2017–2026（10 年嚴格防弊＋2 倍滑價壓測＋95% 信賴區間 `CI95 > 0`）** 全數通過 5 關鐵門的唯二零相關核心引擎：

| 引擎 | 標的與週期 | 10 年 PF (2x 壓測) | Sharpe / MDD | 推播節奏（台北時間） |
| --- | --- | ---: | ---: | --- |
| **引擎 ①（台灣底倉）** | `微台 TMF` 日線 MA60（僅做多） | `3.04` (`2.97`) | `0.84` / `13.5%` (1%R) | 週一～五 **08:47 開盤鎖損** ＋ **13:47 收盤確認** |
| **引擎 ②（海外主力）** | `MNQ/US100` ＋ `MGC/XAUUSD` **Dual 4H 2A-突破 (3.0ATR)** ＋ **2B-純MA60**（僅做多） | `1.68` (`1.63`) | **`1.33`** / **`12.0%`** (1%R) | 每 4H 收盤後 5 分鐘掃描：有新訊號即時推播，無訊號僅於 **19:05** 彙整一次 |

---

## 策略與風控規格（100% 鎖死 10 年原版，零過度擬合）

1. **引擎 ①：`src/scan-tx-daily-ma60.mjs`**
   - 僅用日盤完成日 K（`08:45–13:45`），因果換月（前一日量＋第三個星期三結算日）＋ Panama 向後價差調整，不看夜盤。
   - `日收盤 > MA60` 次日開盤做多；初始硬停損 `Stop = 開盤價 - min(2.0×前日ATR14, 開盤價×5%)`；觸損或收破 `MA60` 次日開盤平倉。
   - 內建百萬帳戶合規口數計算（預設 `NT$1,000,000`、`2.0x` 槓桿上限、`2.0%` 單筆波段風險上限）。
2. **引擎 ②：`src/scan-global-4h.mjs`**
   - 以 Globex `18:00 EST` 錨定重採樣 `MNQ=F` 與 `MGC=F` 1H 行情為已收盤 4H K 棒（嚴格排除形成中 K 棒防重繪），日線 MA60 濾網嚴格只讀 `date < 當前 Globex 交易日` 之已完成日 K。
   - **主引擎 `2A-突破 (3.0ATR)`**：前日日線 `> MA60` 且 4H 收盤突破前 20K 高點 → 次 4H 開盤做多，初始硬停損 `2.0×ATR14`，出場守 `3.0×ATR14` 吊燈追蹤停利或收破前 20K 低點。
   - **高週轉備選 `2B-純MA60`**：4H 收盤站上 `4H MA60` 次 4H 開盤做多，硬停損 `min(2.0×ATR14, 3%)`，收破 `4H MA60` 次 4H 開盤平倉。
   - 同步換算 **Swing Prop CFD 2 位小數彈性手數**（預設 `US$100,000`，`2A` 風險 `0.50%`、`2B` 風險 `0.35%`）與 **CME 微型期貨口數**。

---

## GitHub Variables 選填參數（Settings → Secrets and variables → Actions → Variables）

| Variable 名稱 | 預設值 | 說明 |
| --- | --- | --- |
| `ENABLE_TW_MA60` / `ENABLE_GLOBAL_4H` | `true` / `true` | 個別開關台灣底倉與海外 Dual 4H |
| `ACCOUNT_CAPITAL_TWD` / `MAX_LEVERAGE` / `RISK_PCT_PER_TRADE` | `1000000` / `2.0` / `2.0` | 台灣微台本金、槓桿上限與單筆風險 (%) |
| `MA60_ACTIVE_STOP` / `MA60_ACTIVE_ENTRY` | *(空)* | 台灣微台進場後填入硬停損價，自動監控跳空與盤中觸損 |
| `PROP_ACCOUNT_USD` / `PROP_RISK_PCT_2A` / `PROP_RISK_PCT_2B` | `100000` / `0.5` / `0.35` | 海外 Swing Prop 帳戶規模與 2A / 2B 單筆風險 (%) |
| `MNQ_CFD_USD_PER_PT` / `MGC_CFD_USD_PER_PT` | `1.0` / `100.0` | 平台每 `1.00` 手每點美元價值（下單前務必與你的 Swing Demo 平台核對） |
| `MNQ_ACTIVE_STOP_2A` / `MGC_ACTIVE_STOP_2A` | *(空)* | 海外 2A 進場後填入目前停損價，自動推播觸損警報與 `3×ATR` 吊燈上移提醒 |

## 本機測試指令

```bash
npm test            # 執行全 repo 單元測試（含既有測試＋v3.0 雙核心測試）
npm run v3:summary  # 立即乾跑／推播台灣 MA60 ＋ 海外 Dual 4H
npm run v3:g4h      # 單獨推播海外 Dual 4H
```
