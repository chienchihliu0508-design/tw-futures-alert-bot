import { SSF_CATALOG } from "./ssf-catalog.mjs"

const SSF_URL = "https://tw-ssf-scanner.netlify.app"
const MXF_URL = "https://tw-mxf-scanner.netlify.app"

function hexToBytes(hex) {
  const clean = String(hex || "").trim()
  if (clean.length % 2 !== 0) return new Uint8Array(0)
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

export async function verifyDiscordSignature(rawBody, signatureHex, timestamp, publicKeyHex) {
  if (!signatureHex || !timestamp || !publicKeyHex) return false
  try {
    const keyBytes = hexToBytes(publicKeyHex)
    const sigBytes = hexToBytes(signatureHex)
    const msgBytes = new TextEncoder().encode(timestamp + rawBody)
    const key = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "Ed25519" },
      false,
      ["verify"]
    )
    return await crypto.subtle.verify("Ed25519", key, sigBytes, msgBytes)
  } catch {
    return false
  }
}

function fmt(v) {
  return v == null || !Number.isFinite(v) ? "—" : String(v)
}

function fmtSignPct(v) {
  return v == null || !Number.isFinite(v) ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`
}

function normZh(s) {
  return String(s || "")
    .trim()
    .toUpperCase()
    .replace(/臺/g, "台")
    .replace(/(?:個股|股票)?期貨?$/u, "")
    .replace(/\s+/g, "")
}

const INDEX_ALIASES = new Map([
  ["小台", "mxf"],
  ["小台指", "mxf"],
  ["小台期", "mxf"],
  ["小台指期", "mxf"],
  ["小型台指", "mxf"],
  ["MXF", "mxf"],
  ["微台", "tmf"],
  ["微台指", "tmf"],
  ["微台期", "tmf"],
  ["微台指期", "tmf"],
  ["微型台指", "tmf"],
  ["TMF", "tmf"],
  ["大台", "txf"],
  ["大台指", "txf"],
  ["大台期", "txf"],
  ["台指", "txf"],
  ["台指期", "txf"],
  ["TXF", "txf"],
])

export function resolveIndexAlias(raw) {
  const norm = String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/臺/g, "台")
    .replace(/\s+/g, "")
  return INDEX_ALIASES.get(norm) || null
}

// Instant local lookup across all 294 TAIFEX SSF/ETF contracts (exact > prefix > substring)
export function resolveSSFFromCatalog(rawQuery, catalog = SSF_CATALOG) {
  const raw = String(rawQuery || "").trim()
  if (!raw) return null
  const upper = raw.toUpperCase()

  // 1. Direct CID match (e.g. CDF, OPF) or 2-letter prefix (CD -> CDF)
  const byCid = catalog.find((c) => c.cid === upper)
  if (byCid) return byCid
  if (upper.length === 2) {
    const by2 = catalog.find((c) => c.cid === `${upper}F`)
    if (by2) return by2
  }

  // 2. Stock ID match (e.g. 2330, 2345, 0050)
  const byStock = catalog.find((c) => c.stockId === upper)
  if (byStock) return byStock

  // 3. Chinese name match (exact > prefix > contains; catalog already sorted by volume desc)
  const qNorm = normZh(raw)
  if (qNorm.length >= 2) {
    let exact = null
    let prefix = null
    let substr = null
    for (const c of catalog) {
      const cname = normZh(c.name)
      if (!exact && cname === qNorm) {
        exact = c
        break
      }
      if (!prefix && cname.startsWith(qNorm)) prefix = c
      else if (!substr && cname.includes(qNorm)) substr = c
    }
    return exact || prefix || substr
  }
  return null
}

function verdictMetaSSF(verdict) {
  if (verdict === "LONG_SIGNAL") return { badge: "🟢 做多起爆 (LONG 5/5)", color: 0x0f7b4b }
  if (verdict === "SHORT_SIGNAL") return { badge: "🔴 做空起爆 (SHORT 5/5)", color: 0xc0262d }
  if (verdict === "COMPRESSED_WATCH") return { badge: "🟡 波動壓縮蓄勢中 (WATCH)", color: 0xb45309 }
  return { badge: "⚪ 空手觀望 (PASS)", color: 0x475569 }
}

async function fetchJsonWithTimeout(url, timeoutMs = 15000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      headers: { accept: "application/json" },
      signal: ctrl.signal,
    })
    if (!res.ok) {
      throw new Error(`上游掃描 API 回傳 HTTP ${res.status}`)
    }
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

export async function buildUnifiedQueryResponse(rawQuery, presetKey) {
  const idxMarket = resolveIndexAlias(rawQuery)
  if (idxMarket) {
    return buildMXFQueryResponse(idxMarket, presetKey || "v4")
  }
  return buildSSFQueryResponse(rawQuery, presetKey || "v4_freq")
}

export async function buildSSFQueryResponse(rawTicker, presetKey = "v4_freq") {
  const token = String(rawTicker || "").trim()

  if (!token || token.length < 2 || token.length > 20) {
    return {
      embeds: [
        {
          title: "⚠️ 請輸入股票名稱、股號或期貨代碼",
          description: "範例：`/q 台積電`、`/q 聯電`、`/q 小台`、`/q 2345`、`/q OPF`",
          color: 0xb45309,
        },
      ],
    }
  }

  const idxMarket = resolveIndexAlias(token)
  if (idxMarket) {
    return buildMXFQueryResponse(idxMarket, "v4")
  }

  const localMatch = resolveSSFFromCatalog(token)
  const queryCode = localMatch ? localMatch.cid : token.toUpperCase().replace(/[^A-Z0-9]/g, "")

  if (!queryCode) {
    return {
      embeds: [
        {
          title: `❌ 找不到「${token}」對應的上市個股／ETF 期貨`,
          description: [
            `目前臺灣期貨交易所共有 **${SSF_CATALOG.length}** 檔個股／ETF 期貨。`,
            `• 可直接輸入中文股名（如 \`台積電\`、\`聯電\`、\`智邦\`、\`台灣50\`）、4 碼股號（如 \`2345\`）或期貨代碼（如 \`OPF\`）。`,
            `• 想查指數期貨可直接輸入 \`小台\`、\`微台\` 或 \`大台\`。`,
          ].join("\n"),
          url: SSF_URL,
          color: 0xc0262d,
        },
      ],
    }
  }

  // Relay through our live AWS-hosted scanner API (bypasses Cloudflare->TAIFEX HTTP 520 WAF block)
  const apiUrl = `${SSF_URL}/api/scan-ssf?mode=core&preset=${encodeURIComponent(presetKey)}&custom=${encodeURIComponent(queryCode)}`
  const scanData = await fetchJsonWithTimeout(apiUrl, 20000)

  if (!scanData?.ok) {
    throw new Error(scanData?.error || "無法取得個股期貨即時掃描資料")
  }

  const resolvedCid = scanData.resolvedCustomCids?.[0] || queryCode
  const item =
    (scanData.items || []).find((i) => i.cid === resolvedCid) ||
    (scanData.items || []).find((i) => i.stockId === queryCode)

  if (!item) {
    return {
      embeds: [
        {
          title: `❌ 找不到「${token}」對應的上市個股／ETF 期貨`,
          description: [
            `目前臺灣期貨交易所共有 **${scanData.counts?.totalListedTaifex ?? SSF_CATALOG.length}** 檔個股／ETF 期貨。`,
            `• 可直接輸入中文股名（如 \`台積電\`、\`聯電\`、\`智邦\`、\`台灣50\`）、4 碼股號（如 \`2345\`）或期貨代碼（如 \`OPF\`）。`,
            `• 若為小型高價股期（如小台積電 \`QFF\`），請直接查 \`台積電\` 或 \`2330\` 並以 100 股換算口數。`,
          ].join("\n"),
          url: SSF_URL,
          color: 0xc0262d,
        },
      ],
    }
  }

  const meta = verdictMetaSSF(item.verdict)
  const tp = item.tradePlan || {}
  const ind = item.indicators || {}
  const isBull = (item.lastPrice ?? 0) >= (ind.ema50 ?? 0)
  const dirText = tp.direction === "short" ? "偏空 (Close < EMA50)" : "偏多 (Close ≥ EMA50)"

  const gatesText = (item.gates || [])
    .map((g) => `${g.passed ? "✅" : "❌"} **${g.title}**：${g.actual}`)
    .join("\n")

  const entryAction =
    item.verdict === "LONG_SIGNAL"
      ? `✅ 已觸發做多起爆！參考進場 **${fmt(tp.entryPrice)}**`
      : item.verdict === "SHORT_SIGNAL"
        ? `✅ 已觸發做空起爆！參考進場 **${fmt(tp.entryPrice)}**`
        : item.verdict === "COMPRESSED_WATCH"
          ? isBull
            ? `👀 蓄勢等待：**收盤站上箱頂 \`${fmt(ind.hh6)}\`** 且量能 ≥ 均量即可做多`
            : `👀 蓄勢等待：**收盤跌破箱底 \`${fmt(ind.ll6)}\`** 且量能 ≥ 均量即可做空`
          : `⏸️ 目前非起爆點，建議空手觀望（若想掛警示：偏${isBull ? "多看破箱頂" : "空看跌箱底"} \`${fmt(isBull ? ind.hh6 : ind.ll6)}\`）`

  const exitLines = [
    `• **初始 1R 停損 (1.2×ATR)**：\`${fmt(tp.stopPrice)}\`（距現價 ${fmt(tp.stopDist)} 元 / ${fmt(tp.stopPct)}%）`,
    `• **階段一 (+1.5R 移至保本)**：觸發價 \`${fmt(tp.beTriggerPrice)}\` → 移保本 \`${fmt(tp.beStopPrice)}\``,
    `• **階段二 (移動停利防守)**：2×ATR 吊燈 \`${fmt(tp.chandelierPrice)}\` ／ EMA13 \`${fmt(tp.ema13Exit)}\``,
    `• **階段三 (+3.0R 目標鎖利)**：目標價 \`${fmt(tp.target3RPrice)}\` ／ 前2日鎖利 \`${fmt(tp.lock3RPrice)}\``,
  ].join("\n")

  const liqNote = item.liquidityWarn
    ? `⚠️ 流動性警示：委買賣價差 \`${item.spreadPct ?? "—"}%\`、20日均量 \`${(item.avgVol20 ?? 0).toLocaleString()}\` 口（請改用限價單防滑價）`
    : `流動性正常：委買賣價差 \`${item.spreadPct ?? "—"}%\`、20日均量 \`${(item.avgVol20 ?? 0).toLocaleString()}\` 口`

  return {
    embeds: [
      {
        title: `${meta.badge}｜${item.name} (${item.cid}${item.stockId ? ` / ${item.stockId}` : ""})`,
        description: `${entryAction}\n${item.miniHint ? `💡 ${item.miniHint}` : ""}`.trim(),
        url: SSF_URL,
        color: meta.color,
        fields: [
          {
            name: "最新報價／現貨價差",
            value: `**${fmt(item.lastPrice)}** (${fmtSignPct(item.diffRate)})\n現貨 ${fmt(item.spotPrice)}｜基差 ${fmt(item.basis)}`,
            inline: true,
          },
          {
            name: "趨勢方向／量能",
            value: `${dirText}\n當日 ${(item.volume ?? 0).toLocaleString()} 口 (${fmt(ind.volRatio)}×均量)`,
            inline: true,
          },
          {
            name: "6 日箱體／波動狀態",
            value: `箱底 \`${fmt(ind.ll6)}\` ～ 箱頂 \`${fmt(ind.hh6)}\`\n壓縮 ${fmt(ind.compRatio)}×ATR｜ATR ${fmt(ind.atr14)}`,
            inline: true,
          },
          {
            name: `5 道閘門明細 (${item.passedCount}/${item.totalGates})`,
            value: gatesText || "—",
            inline: false,
          },
          {
            name: "建議進出場與移動停利參考價位",
            value: exitLines,
            inline: false,
          },
          {
            name: "流動性與滑價評估",
            value: liqNote,
            inline: false,
          },
        ],
        footer: { text: `${scanData.preset?.name || "V4"} · ${scanData.scannedAt}` },
      },
    ],
  }
}

export async function buildMXFQueryResponse(market = "mxf", presetKey = "v4") {
  const mkt = ["mxf", "tmf", "txf"].includes(String(market).toLowerCase())
    ? String(market).toLowerCase()
    : "mxf"

  const apiUrl = `${MXF_URL}/api/scan?market=${encodeURIComponent(mkt)}&preset=${encodeURIComponent(presetKey)}`
  const data = await fetchJsonWithTimeout(apiUrl, 15000)

  if (!data?.ok) {
    throw new Error(data?.error || "無法取得小台指即時掃描資料")
  }

  const scan = data.scan || {}
  const tp = scan.tradePlan || {}
  const ind = scan.latestIndicators || {}
  const brief = data.dailyBrief || {}

  const color =
    scan.verdict === "LONG_SIGNAL"
      ? 0x0f7b4b
      : scan.verdict === "SHORT_SIGNAL"
        ? 0xc0262d
        : scan.verdict === "COMPRESSED_WATCH"
          ? 0xb45309
          : 0x475569

  const gatesText = (scan.gates || [])
    .map((g) => `${g.passed ? "✅" : "❌"} **${g.title}**：${g.actual}`)
    .join("\n")

  const exitLines = [
    `• **參考進場 → 初始 1R 停損**：\`${fmt(tp.entryPrice)}\` → **\`${fmt(tp.stopPrice)}\`**（距離 ${fmt(tp.stopDist)} 點）`,
    `• **階段一 (+1.5R 保本)**：觸發 \`${fmt(tp.beTriggerPrice)}\` → 移保本 \`${fmt(tp.beStopPrice)}\``,
    `• **階段二 (移動停利)**：2×ATR 吊燈 \`${fmt(tp.chandelierPrice)}\` ／ EMA13 \`${fmt(tp.ema13Exit)}\``,
    `• **階段三 (+3.0R 目標)**：目標 \`${fmt(tp.target3RPrice)}\` ／ 前2K鎖利 \`${fmt(tp.lock3RPrice)}\``,
  ].join("\n")

  return {
    embeds: [
      {
        title: `${scan.verdictTitle || "空手觀望"}｜${data.market?.displayName || mkt.toUpperCase()}`,
        description: brief.summaryNote || scan.verdictDetail || "",
        url: MXF_URL,
        color,
        fields: [
          {
            name: "即時報價／趨勢",
            value: `**${fmt(data.liveQuote?.lastPrice)}**\n${brief.trendBias || "—"}`,
            inline: true,
          },
          {
            name: "6K 壓縮箱體",
            value: `箱底 \`${fmt(ind.ll6)}\` ～ 箱頂 \`${fmt(ind.hh6)}\`\n壓縮 ${fmt(ind.compRatio)}×ATR`,
            inline: true,
          },
          {
            name: "波動環境",
            value: `${brief.volRegime || "—"}\nATR ${fmt(ind.atr14)} / MA40 ${fmt(ind.atrSma40)}`,
            inline: true,
          },
          {
            name: `6 道閘門明細 (${scan.passedCount ?? 0}/${scan.totalGates ?? 6})`,
            value: gatesText || "—",
            inline: false,
          },
          {
            name: "建議進出場與 TTP 移動停利參考點位",
            value: exitLines,
            inline: false,
          },
        ],
        footer: { text: `${data.preset?.name || "V4"} · ${data.scannedAt}` },
      },
    ],
  }
}

async function patchDiscordFollowup(appId, interactionToken, payload) {
  const url = `https://discord.com/api/v10/webhooks/${appId}/${interactionToken}/messages/@original`
  const res = await fetch(url, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const txt = await res.text().catch(() => "")
    console.error("Discord followup PATCH failed:", res.status, txt.slice(0, 200))
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "GET") {
      return new Response(
        JSON.stringify({
          ok: true,
          service: "tw-futures-discord-bot",
          catalogCount: SSF_CATALOG.length,
          commands: ["/q <名稱或代號>", "/ssf <代號>", "/mxf [mxf|tmf|txf]"],
        }),
        { headers: { "content-type": "application/json; charset=utf-8" } }
      )
    }

    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 })
    }

    const rawBody = await request.text()
    const sig = request.headers.get("X-Signature-Ed25519") || ""
    const ts = request.headers.get("X-Signature-Timestamp") || ""
    const ok = await verifyDiscordSignature(rawBody, sig, ts, env.DISCORD_PUBLIC_KEY)
    if (!ok) {
      return new Response("Invalid request signature", { status: 401 })
    }

    const interaction = JSON.parse(rawBody)

    // Type 1: Discord PING verification handshake
    if (interaction.type === 1) {
      return new Response(JSON.stringify({ type: 1 }), {
        headers: { "content-type": "application/json" },
      })
    }

    // Type 2: Application Slash Command (/q, /ssf, /mxf)
    if (interaction.type === 2) {
      const cmdName = interaction.data?.name
      const opts = Object.fromEntries(
        (interaction.data?.options || []).map((o) => [o.name, o.value])
      )
      const appId = interaction.application_id || env.DISCORD_APPLICATION_ID
      const token = interaction.token

      ctx.waitUntil(
        (async () => {
          try {
            let reply
            if (cmdName === "q") {
              reply = await buildUnifiedQueryResponse(opts.name)
            } else if (cmdName === "ssf") {
              reply = await buildSSFQueryResponse(opts.code, opts.preset || "v4_freq")
            } else if (cmdName === "mxf") {
              reply = await buildMXFQueryResponse(opts.market || "mxf", opts.preset || "v4")
            } else {
              reply = { content: `不支援的指令：/${cmdName}` }
            }
            await patchDiscordFollowup(appId, token, reply)
          } catch (err) {
            await patchDiscordFollowup(appId, token, {
              embeds: [
                {
                  title: "⚠️ 查詢即時行情失敗",
                  description: String(err?.message || "即時行情來源暫時無回應，請稍後再試。"),
                  color: 0xc0262d,
                },
              ],
            })
          }
        })()
      )

      // Type 5: Deferred channel message with source ("Thinking...")
      return new Response(JSON.stringify({ type: 5 }), {
        headers: { "content-type": "application/json" },
      })
    }

    return new Response(JSON.stringify({ type: 4, data: { content: "未知的互動類型" } }), {
      headers: { "content-type": "application/json" },
    })
  },
}
