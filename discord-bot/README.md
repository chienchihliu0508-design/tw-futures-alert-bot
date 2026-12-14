# Discord 互動指令機器人（`/ssf 2345` ＋ `/mxf`）設定指南

建置完成後，只要在你的 Discord 私人頻道輸入：
- `/ssf 2345`（或 `/ssf 2330`、`/ssf OPF`）→ 1 秒內回傳該個股期貨最新報價、5 道閘門明細、建議進場／1R 停損／+1.5R 保本／吊燈停利／+3R 目標與買賣價差警示
- `/mxf`（可選 `mxf` / `tmf` / `txf`）→ 1 秒內回傳小台指 15 分 K 最新狀態與完整點位計畫

全程使用 **Cloudflare Workers 免費方案**（每天 10 萬次請求免費，不耗 Netlify 額度，不用開電腦）。

---

## 3 分鐘啟用步驟

### 步驟 1：建立免費 Discord Bot（約 1 分鐘）
1. 打開 [Discord Developer Portal](https://discord.com/developers/applications) → 右上角 **New Application** → 取名（例：`期貨戰情機器人`）→ Create
2. 在 **General Information** 頁面複製兩個值：
   - **APPLICATION ID**（一串數字）
   - **PUBLIC KEY**（64 碼英數）
3. 點左側 **Bot** → 點 **Reset Token** 複製 **Bot Token**
4. 邀請機器人進你的私人伺服器：
   - 點左側 **OAuth2** → **URL Generator**
   - Scopes 勾選 `bot` 與 `applications.commands`
   - 複製下方產生的網址到瀏覽器開啟，選你的私人伺服器按授權

### 步驟 2：取得免費 Cloudflare API Token（約 1 分鐘）
1. 免費註冊／登入 [Cloudflare Dashboard](https://dash.cloudflare.com/)
2. 右上角頭像 → **My Profile** → **API Tokens** → **Create Token**
3. 選現成範本 **Edit Cloudflare Workers** → **Continue to summary** → **Create Token** → 複製 Token

### 步驟 3：填進 GitHub Secrets 並一鍵部署（約 1 分鐘）
1. 到本 repo 的 [Secrets 設定頁](https://github.com/chienchihliu0508-design/tw-futures-alert-bot/settings/secrets/actions) 新增 4 個 Repository secrets：
   - `DISCORD_APPLICATION_ID`
   - `DISCORD_PUBLIC_KEY`
   - `DISCORD_BOT_TOKEN`
   - `CLOUDFLARE_API_TOKEN`（若有多個 Cloudflare 帳號，可選填 `CLOUDFLARE_ACCOUNT_ID`）
2. 到 [Actions 頁](https://github.com/chienchihliu0508-design/tw-futures-alert-bot/actions) → 點左側 **Deploy Discord Slash Bot (/ssf + /mxf)** → 點 **Run workflow**
3. 部署完成後，在日誌會看到你的 Worker 網址（例如 `https://tw-futures-discord-bot.<你的子網域>.workers.dev`）
4. 最後回到 Discord Developer Portal → **General Information** → 把那個網址貼進 **INTERACTIONS ENDPOINT URL** → 按 **Save Changes**（Discord 會自動送 PING 驗證，出現綠色勾勾就大功告成！）

完成後回到你的 Discord 頻道打 `/ssf 2345`，就會立刻跳出指令選單並秒回完整交易卡片！
