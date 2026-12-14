const appId = (process.env.DISCORD_APPLICATION_ID || "").trim()
const botToken = (process.env.DISCORD_BOT_TOKEN || "").trim()

if (!appId || !botToken) {
  console.error("缺少 DISCORD_APPLICATION_ID 或 DISCORD_BOT_TOKEN 環境變數")
  process.exit(1)
}

const commands = [
  {
    name: "q",
    description: "輸入中文名稱或代號即查交易訊號與進出場價（例：台積電、聯電、小台、微台、2345）",
    options: [
      {
        name: "name",
        description: "輸入名稱或代號（如 台積電、聯電、智邦、小台、微台、大台、2330）",
        type: 3, // STRING
        required: true,
      },
    ],
  },
  {
    name: "ssf",
    description: "查詢台灣個股／ETF 期貨最新 V4 狀態與建議進出場價（例：台積電、聯電、2345、OPF）",
    options: [
      {
        name: "code",
        description: "輸入中文股名（如 台積電、聯電）、4 碼股號（2345）或期貨代碼（OPF）",
        type: 3, // STRING
        required: true,
      },
      {
        name: "preset",
        description: "選填：波段策略檔位（預設 V4 日K精選多空）",
        type: 3,
        required: false,
        choices: [
          { name: "V4 日K 精選多空 (預設)", value: "v4_freq" },
          { name: "V4 日K 嚴選多空", value: "v4_strict" },
          { name: "V4 日K 順勢純做多", value: "v4_long" },
        ],
      },
    ],
  },
  {
    name: "mxf",
    description: "查詢小台指 / 微台指 / 大台指 15 分 K 最新 V4 狀態與建議進出場點位",
    options: [
      {
        name: "market",
        description: "選填：契約別（預設小台指 MXF）",
        type: 3,
        required: false,
        choices: [
          { name: "小台指 MXF (預設)", value: "mxf" },
          { name: "微台指 TMF", value: "tmf" },
          { name: "大台指 TXF", value: "txf" },
        ],
      },
      {
        name: "preset",
        description: "選填：策略檔位（預設 V4 實戰穩健版）",
        type: 3,
        required: false,
        choices: [
          { name: "V4 實戰穩健版 (預設)", value: "v4" },
          { name: "V3 順勢升級版", value: "v3" },
          { name: "V2 原版動態停損", value: "v2" },
        ],
      },
    ],
  },
]

const url = `https://discord.com/api/v10/applications/${appId}/commands`
const res = await fetch(url, {
  method: "PUT",
  headers: {
    "content-type": "application/json",
    authorization: `Bot ${botToken}`,
  },
  body: JSON.stringify(commands),
})

const data = await res.json().catch(() => null)
if (!res.ok) {
  console.error("註冊 Discord 斜線指令失敗:", res.status, JSON.stringify(data))
  process.exit(1)
}

console.log(
  "✅ 成功註冊 Discord 斜線指令:",
  Array.isArray(data) ? data.map((c) => `/${c.name}`).join(", ") : JSON.stringify(data)
)
