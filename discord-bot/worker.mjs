import { SSF_CATALOG } from "./ssf-catalog.mjs"
import { dispatchAlerts, getTaipeiClock, pruneSentKeys } from "../src/notify.mjs"
import {
  buildDivSignalPayload,
  buildDivSummaryPayload,
  buildDivWatchPayload,
  buildMXFSignalPayload,
  buildMXFSummaryPayload,
  buildMXFWatchPayload,
  buildSSFBreakoutPayload,
  buildSSFCloseSummaryPayload,
  buildSSFWatchPayload,
} from "../src/formatters.mjs"
import {
  DEFAULT_CAPITAL_NTD,
  DEFAULT_RISK_PCT,
  computeMXFRiskPlan,
  enrichSSFItemWithRisk,
  isActionableSSFBreakout,
} from "../src/risk-sizing.mjs"
import { runSSFScan } from "../src/scan-ssf.mjs"
import { runMXFScan } from "../src/scan-mxf.mjs"
import { runDivergenceScan } from "../src/scan-divergence.mjs"
import { runDailyMA60Scan } from "../src/scan-tx-daily-ma60.mjs"
import { runGlobal4HScan } from "../src/scan-global-4h.mjs"
import { buildDailyMA60Payload, buildGlobal4HPayload } from "../src/formatters-v3.mjs"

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

function envBool(val, fallback) {
  if (val == null || String(val).trim() === "") return fallback
  return !["0", "false", "no", "off"].includes(String(val).trim().toLowerCase())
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

  const byCid = catalog.find((c) => c.cid === upper)
  if (byCid) return byCid
  if (upper.length === 2) {
    const by2 = catalog.find((c) => c.cid === `${upper}F`)
    if (by2) return by2
  }

  const byStock = catalog.find((c) => c.stockId === upper)
  if (byStock) return byStock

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

async function fetchJsonWithTimeout(url, timeoutMs = 20000) {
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

function readRiskOpts(env = {}) {
  const cap = Number(env?.ACCOUNT_CAPITAL_NTD)
  const rp = Number(env?.RISK_PER_TRADE_PCT)
  const coreUsed = Number(env?.CORE_USED_MARGIN_NTD)
  const staticMgn = Number(env?.STATIC_MARGIN_PER_CONTRACT_NTD)
  const maxAcctPct = Number(env?.MAX_ACCOUNT_MARGIN_PCT)
  return {
    capitalNtd: Number.isFinite(cap) && cap > 0 ? cap : DEFAULT_CAPITAL_NTD,
    riskPct: Number.isFinite(rp) && rp > 0 ? rp : DEFAULT_RISK_PCT,
    coreUsedMarginNtd: Number.isFinite(coreUsed) && coreUsed >= 0 ? coreUsed : 0,
    staticMarginPerContractNtd: Number.isFinite(staticMgn) && staticMgn > 0 ? staticMgn : null,
    maxAccountMarginPct: Number.isFinite(maxAcctPct) && maxAcctPct > 0 ? maxAcctPct : 0.35,
  }
}

function fmtRiskField(rp) {
  if (!rp) return "—"
  if (rp.riskLocked) {
    const costPart = rp.riskPerContractNtd != null ? `單口風險 NT$${rp.riskPerContractNtd.toLocaleString()}｜` : ""
    return `🔒 ${costPart}${rp.lockReason || "鎖定 0 口"}`
  }
  return `單口含費稅滑價 **NT$${rp.riskPerContractNtd.toLocaleString()}** (費${rp.roundtripFeeNtd}/稅${rp.roundtripTaxNtd}/滑${rp.estSlippageNtd})｜預算 NT$${rp.riskBudgetNtd.toLocaleString()} → 可下 **${rp.maxContracts} 口**`
}

export async function fetchSSFWithFallback(env = {}, { mode = "dynamic", presetKey = "v4_freq", rawCustom = "", capitalNtd, riskPct } = {}) {
  const riskOpts = {
    capitalNtd: capitalNtd ?? readRiskOpts(env).capitalNtd,
    riskPct: riskPct ?? readRiskOpts(env).riskPct,
  }
  const base = String(env?.SSF_API_BASE || SSF_URL).replace(/\/$/, "")
  const apiUrl = `${base}/api/scan-ssf?mode=${encodeURIComponent(mode)}&preset=${encodeURIComponent(presetKey)}${rawCustom ? `&custom=${encodeURIComponent(rawCustom)}` : ""}`
  let upstreamErr = null
  try {
    const res = await fetchJsonWithTimeout(apiUrl, 15000)
    if (res?.ok) {
      return {
        ...res,
        items: (res.items || []).map((it) => enrichSSFItemWithRisk(it, riskOpts)),
      }
    }
    upstreamErr = res?.error === "usage_exceeded" ? "Netlify usage_exceeded 配額已滿" : (res?.error || "上游未回傳 ok")
  } catch (err) {
    upstreamErr = err?.message || String(err)
  }
  console.warn(`[worker] SSF upstream failed (${upstreamErr}), falling back to direct scanSSFScan`)
  try {
    const fallback = await runSSFScan({ mode, presetKey, rawCustom, ...riskOpts })
    return {
      ...fallback,
      sourceMode: "direct_fallback",
      upstreamWarning: upstreamErr,
      items: (fallback.items || []).map((it) => enrichSSFItemWithRisk(it, riskOpts)),
    }
  } catch (fbErr) {
    throw new Error(`上游 Netlify 異常（${upstreamErr}）；直接連線期交所備援失敗（${fbErr?.message || fbErr}）`)
  }
}

export async function fetchMXFWithFallback(env = {}, { market = "mxf", presetKey = "v4", capitalNtd, riskPct } = {}) {
  const riskOpts = {
    capitalNtd: capitalNtd ?? readRiskOpts(env).capitalNtd,
    riskPct: riskPct ?? readRiskOpts(env).riskPct,
  }
  const base = String(env?.MXF_API_BASE || MXF_URL).replace(/\/$/, "")
  const apiUrl = `${base}/api/scan?market=${encodeURIComponent(market)}&preset=${encodeURIComponent(presetKey)}`
  let upstreamErr = null
  try {
    const data = await fetchJsonWithTimeout(apiUrl, 15000)
    if (data?.ok) {
      const scan = data.scan || {}
      const rp = scan.riskPlan || data.riskPlan || (scan.tradePlan
        ? computeMXFRiskPlan({
            entryPrice: scan.tradePlan.entryPrice,
            stopDist: scan.tradePlan.stopDist,
            pointValue: data.market?.pointValue ?? (market === "tmf" ? 10 : market === "txf" ? 200 : 50),
            ...riskOpts,
          })
        : null)
      return { ...data, riskPlan: rp, scan: { ...scan, riskPlan: rp } }
    }
    upstreamErr = data?.error === "usage_exceeded" ? "Netlify usage_exceeded 配額已滿" : (data?.error || "上游未回傳 ok")
  } catch (err) {
    upstreamErr = err?.message || String(err)
  }
  console.warn(`[worker] MXF upstream failed (${upstreamErr}), falling back to direct runMXFScan`)
  try {
    const fallback = await runMXFScan({ market, presetKey, ...riskOpts })
    return {
      ...fallback,
      sourceMode: "direct_fallback",
      upstreamWarning: upstreamErr,
    }
  } catch (fbErr) {
    throw new Error(`上游 Netlify 異常（${upstreamErr}）；直接連線期交所備援失敗（${fbErr?.message || fbErr}）`)
  }
}

export async function buildUnifiedQueryResponse(rawQuery, presetKey, env = {}) {
  const idxMarket = resolveIndexAlias(rawQuery)
  if (idxMarket) {
    return buildMXFQueryResponse(idxMarket, presetKey || "v4", env)
  }
  return buildSSFQueryResponse(rawQuery, presetKey || "v4_freq", env)
}

export async function buildSSFQueryResponse(rawTicker, presetKey = "v4_freq", env = {}) {
  const token = String(rawTicker || "").trim()

  if (!token || token.length < 2 || token.length > 20) {
    return {
      embeds: [
        {
          title: "⚠️ 請輸入股票名稱、股號或期貨代碼",
          description: "範例：`/q 台積電`、`/q 小型台積電`、`/q QFF`、`/q 小台`、`/q 2345`",
          color: 0xb45309,
        },
      ],
    }
  }

  const idxMarket = resolveIndexAlias(token)
  if (idxMarket) {
    return buildMXFQueryResponse(idxMarket, "v4", env)
  }

  const localMatch = resolveSSFFromCatalog(token)
  const queryCode = localMatch ? localMatch.cid : token.toUpperCase().replace(/[^A-Z0-9]/g, "")

  if (!queryCode) {
    return {
      embeds: [
        {
          title: `❌ 找不到「${token}」對應的上市個股／ETF 期貨`,
          description: [
            `目前臺灣期貨交易所共有 **${SSF_CATALOG.length}** 檔個股／ETF／小型股期。`,
            `• 可直接輸入中文股名（如 \`台積電\`、\`小型台積電\`、\`智邦\`、\`台灣50\`）、4 碼股號（如 \`2345\`）或期貨代碼（如 \`QFF\`、\`OPF\`）。`,
            `• 想查指數期貨可直接輸入 \`小台\`、\`微台\` 或 \`大台\`。`,
          ].join("\n"),
          url: SSF_URL,
          color: 0xc0262d,
        },
      ],
    }
  }

  const scanData = await fetchSSFWithFallback(env, {
    mode: "core",
    presetKey,
    rawCustom: queryCode,
  })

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
            `目前臺灣期貨交易所共有 **${scanData.counts?.totalListedTaifex ?? SSF_CATALOG.length}** 檔個股／ETF／小型股期。`,
            `• 可直接輸入中文股名（如 \`台積電\`、\`小型台積電\`、\`智邦\`、\`台灣50\`）、4 碼股號（如 \`2345\`）或期貨代碼（如 \`QFF\`、\`OPF\`）。`,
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
            name: "風控口數試算（含費稅滑價）",
            value: fmtRiskField(item.riskPlan),
            inline: false,
          },
          {
            name: "流動性與滑價評估",
            value: liqNote,
            inline: false,
          },
        ],
        footer: { text: `${scanData.preset?.name || "V4"} · ${scanData.scannedAt}${scanData.sourceMode === "direct_fallback" ? " · 直連備援" : ""}` },
      },
    ],
  }
}

export async function buildMXFQueryResponse(market = "mxf", presetKey = "v4", env = {}) {
  const mkt = ["mxf", "tmf", "txf"].includes(String(market).toLowerCase())
    ? String(market).toLowerCase()
    : "mxf"

  const data = await fetchMXFWithFallback(env, { market: mkt, presetKey })

  if (!data?.ok) {
    throw new Error(data?.error || "無法取得小台指即時掃描資料")
  }

  const scan = data.scan || {}
  const tp = scan.tradePlan || {}
  const ind = scan.latestIndicators || {}
  const brief = data.dailyBrief || {}
  const rp = scan.riskPlan || data.riskPlan || null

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
          {
            name: "風控口數試算（含費稅滑價）",
            value: fmtRiskField(rp),
            inline: false,
          },
        ],
        footer: { text: `${data.preset?.name || "V4"} · ${data.scannedAt}${data.sourceMode === "direct_fallback" ? " · 直連備援" : ""}` },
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

// --- Exact-Second Cloudflare Cron Scheduler (Every 15m + 13:15 Close Confirm) ---
let memoryDedup = {}
const memoryDivBars = {}

async function loadDivBarsState(env, market = "tmf") {
  const key = `div_bars_v1:${String(market).toLowerCase()}`
  if (env?.ALERT_STATE) {
    try {
      const parsed = await env.ALERT_STATE.get(key, { type: "json" })
      if (parsed && (Array.isArray(parsed.bars60m) || Array.isArray(parsed.bars30m))) {
        return parsed
      }
    } catch {
      // fall back to memory
    }
  }
  return memoryDivBars[key] || null
}

async function saveDivBarsState(env, market = "tmf", nextState) {
  if (!nextState) return
  const key = `div_bars_v1:${String(market).toLowerCase()}`
  memoryDivBars[key] = nextState
  if (env?.ALERT_STATE) {
    try {
      await env.ALERT_STATE.put(key, JSON.stringify(nextState))
    } catch (e) {
      console.error("KV div bars save error:", e?.message || e)
    }
  }
}

function isValidNumStr(val) {
  if (typeof val === "number") return Number.isFinite(val)
  if (typeof val === "string") {
    const s = val.trim()
    if (s === "") return false
    return Number.isFinite(Number(s))
  }
  return false
}

function parseTimestampMs(raw) {
  if (raw === null || raw === undefined || typeof raw === "boolean") return NaN
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : NaN
  if (typeof raw !== "string") return NaN
  const s = raw.trim()
  if (s === "") return NaN
  const n = Number(s)
  if (Number.isFinite(n) && n > 1e11) return n
  const ms = Date.parse(s)
  return Number.isFinite(ms) ? ms : NaN
}

export async function loadCoreRiskState(env = {}, nowMs = Date.now()) {
  const base = readRiskOpts(env)
  const maxAgeHoursRaw = env?.CORE_RISK_MAX_AGE_HOURS
  const maxAgeHours = isValidNumStr(maxAgeHoursRaw) && Number(maxAgeHoursRaw) > 0 ? Number(maxAgeHoursRaw) : 36
  const maxAgeMs = maxAgeHours * 3600 * 1000

  const hasExplicitEnvCore = env?.CORE_USED_MARGIN_NTD !== undefined && env?.CORE_USED_MARGIN_NTD !== null && String(env.CORE_USED_MARGIN_NTD).trim() !== ""
  const envCoreValid = hasExplicitEnvCore && isValidNumStr(env.CORE_USED_MARGIN_NTD) && Number(env.CORE_USED_MARGIN_NTD) >= 0

  if (hasExplicitEnvCore && !envCoreValid) {
    return {
      ...base,
      riskStateValid: false,
      riskLockReason: `環境變數 CORE_USED_MARGIN_NTD 無效 (${String(env.CORE_USED_MARGIN_NTD)})，Fail-Closed 鎖定 0 口`,
      riskStateSource: "env_invalid",
    }
  }

  // When ALERT_STATE KV is bound, it is the authoritative live risk source:
  // missing, corrupt, invalid, throwing, or stale (>36h) KV ALWAYS fails CLOSED (NEVER bypassed by untimestamped env!)
  if (env?.ALERT_STATE) {
    try {
      const kvRisk = await env.ALERT_STATE.get("core_risk_state_v1", { type: "json" })
      if (!kvRisk || typeof kvRisk !== "object" || Array.isArray(kvRisk)) {
        return {
          ...base,
          riskStateValid: false,
          riskLockReason: "KV core_risk_state_v1 缺失或格式錯誤，Fail-Closed 鎖定 0 口",
          riskStateSource: "kv_missing_or_corrupt",
        }
      }

      if (!isValidNumStr(kvRisk.coreUsedMarginNtd) || Number(kvRisk.coreUsedMarginNtd) < 0) {
        return {
          ...base,
          riskStateValid: false,
          riskLockReason: `KV coreUsedMarginNtd 無效 (${String(kvRisk.coreUsedMarginNtd)})，Fail-Closed 鎖定 0 口`,
          riskStateSource: "kv_invalid_margin",
        }
      }

      const rawTs = kvRisk.updatedAt ?? kvRisk.asofTs ?? kvRisk.ts ?? kvRisk.timestamp
      const tsMs = parseTimestampMs(rawTs)
      if (!Number.isFinite(tsMs) || nowMs - tsMs > maxAgeMs || tsMs - nowMs > 5 * 60 * 1000) {
        return {
          ...base,
          riskStateValid: false,
          riskLockReason: `KV core_risk_state_v1 已過期或缺少有效時間戳 (${String(rawTs ?? "none")})，Fail-Closed 鎖定 0 口`,
          riskStateSource: "kv_stale",
        }
      }

      base.coreUsedMarginNtd = Number(kvRisk.coreUsedMarginNtd)
      if (kvRisk.staticMarginPerContractNtd !== undefined && kvRisk.staticMarginPerContractNtd !== null) {
        if (!isValidNumStr(kvRisk.staticMarginPerContractNtd) || Number(kvRisk.staticMarginPerContractNtd) <= 0) {
          return {
            ...base,
            riskStateValid: false,
            riskLockReason: `KV staticMarginPerContractNtd 無效 (${String(kvRisk.staticMarginPerContractNtd)})，Fail-Closed 鎖定 0 口`,
            riskStateSource: "kv_invalid_static_margin",
          }
        }
        base.staticMarginPerContractNtd = Number(kvRisk.staticMarginPerContractNtd)
      }
      if (kvRisk.maxAccountMarginPct !== undefined && kvRisk.maxAccountMarginPct !== null) {
        if (!isValidNumStr(kvRisk.maxAccountMarginPct) || Number(kvRisk.maxAccountMarginPct) <= 0) {
          return {
            ...base,
            riskStateValid: false,
            riskLockReason: `KV maxAccountMarginPct 無效 (${String(kvRisk.maxAccountMarginPct)})，Fail-Closed 鎖定 0 口`,
            riskStateSource: "kv_invalid_max_pct",
          }
        }
        base.maxAccountMarginPct = Number(kvRisk.maxAccountMarginPct)
      }
      if (kvRisk.capitalNtd !== undefined && kvRisk.capitalNtd !== null) {
        if (!isValidNumStr(kvRisk.capitalNtd) || Number(kvRisk.capitalNtd) <= 0) {
          return {
            ...base,
            riskStateValid: false,
            riskLockReason: `KV capitalNtd 無效 (${String(kvRisk.capitalNtd)})，Fail-Closed 鎖定 0 口`,
            riskStateSource: "kv_invalid_capital",
          }
        }
        base.capitalNtd = Number(kvRisk.capitalNtd)
      }
      return { ...base, riskStateValid: true, riskLockReason: null, riskStateSource: "kv" }
    } catch (err) {
      return {
        ...base,
        riskStateValid: false,
        riskLockReason: `KV core_risk_state_v1 讀取失敗 (${err?.message || err})，Fail-Closed 鎖定 0 口`,
        riskStateSource: "kv_error",
      }
    }
  }

  // No KV bound: require BOTH valid CORE_USED_MARGIN_NTD AND fresh CORE_USED_MARGIN_UPDATED_AT timestamp!
  if (envCoreValid) {
    const envTsMs = parseTimestampMs(env?.CORE_USED_MARGIN_UPDATED_AT)
    if (!Number.isFinite(envTsMs) || nowMs - envTsMs > maxAgeMs || envTsMs - nowMs > 5 * 60 * 1000) {
      return {
        ...base,
        riskStateValid: false,
        riskLockReason: "未綁定 KV 且環境變數缺少新鮮 CORE_USED_MARGIN_UPDATED_AT 時間戳，Fail-Closed 鎖定 0 口",
        riskStateSource: "env_missing_or_stale_ts",
      }
    }
    return { ...base, riskStateValid: true, riskLockReason: null, riskStateSource: "env_timestamped" }
  }
  return {
    ...base,
    riskStateValid: false,
    riskLockReason: "未綁定 ALERT_STATE KV 且未設定具時效之 CORE_USED_MARGIN_NTD，Fail-Closed 鎖定 0 口",
    riskStateSource: "no_source",
  }
}

export async function buildDivQueryResponse(market = "tmf", engines = "rsi60,obv30", env = {}, { nowMs = Date.now(), preloadedBars = null } = {}) {
  const mkt = ["tmf", "mxf", "txf"].includes(String(market || "").toLowerCase())
    ? String(market).toLowerCase()
    : "tmf"
  const risk = await loadCoreRiskState(env, nowMs)
  const storedState = await loadDivBarsState(env, mkt)
  const divData = await runDivergenceScan({
    market: mkt,
    engines: engines || String(env?.DIV_ENGINES || "rsi60,obv30"),
    capitalNtd: risk.capitalNtd,
    coreUsedMarginNtd: risk.coreUsedMarginNtd,
    staticMarginPerContractNtd: risk.staticMarginPerContractNtd,
    maxAccountMarginPct: risk.maxAccountMarginPct,
    riskStateInvalid: !risk.riskStateValid,
    riskLockReason: risk.riskLockReason,
    storedState,
    preloadedBars,
    nowMs,
  })
  await saveDivBarsState(env, mkt, divData.nextStoredState)
  const payload = buildDivSummaryPayload(divData)
  return { embeds: payload.discordEmbeds, divData }
}

/**
 * Pure cron dispatch gate for divergence alerts:
 * NEVER dispatches a new LONG/BOS/WATCH alert unless `riskStateValid === true`
 * AND the persistent state machine + live risk plan BOTH approve `contracts > 0`.
 */
export function decideDivCronAlerts(divData, { mktKey = "TMF", session = "day", allowLockedAlerts = false, divNotifyWatch = false } = {}) {
  const dispatches = []
  const notes = []
  if (!divData || !divData.riskControls?.riskStateValid) {
    notes.push(`DIV 風控狀態無效或過期，Fail-Closed 禁止新增曝險推播 (${mktKey})`)
    return { dispatches, notes }
  }
  const rsi = divData.engines?.rsi60
  const obv = divData.engines?.obv30
  const app = divData.approvedAlerts || {}

  const rsiSafeC = Math.min(Number(app.rsi60?.contracts || 0), Number(rsi?.riskPlan?.maxContracts || 0))
  if (app.rsi60 && rsiSafeC > 0 && rsi?.verdict === "LONG_SIGNAL") {
    if (!allowLockedAlerts && rsi.riskPlan?.riskLocked) {
      notes.push(`DIV RSI60 風控鎖定 0 口略過 (${mktKey})`)
    } else {
      dispatches.push({
        kind: "signal",
        engine: "rsi60",
        contracts: rsiSafeC,
        sigKey: `DIV|${mktKey}|RSI60|${app.rsi60.signalId || rsi.signalEvent?.confirmBar?.label || rsi.latestBar?.label}|LONG_SIGNAL`,
        title:
          session === "night"
            ? "🚨 【夜盤 60m RSI 底背離做多】Immediate 2R（微台子倉）"
            : "🚨 【日盤 60m RSI 底背離做多】Immediate 2R（微台子倉）",
        sentNote: `DIV 推播 60m RSI 底背離做多 (${mktKey}, ${rsiSafeC}口)`,
      })
    }
  } else if (rsi?.verdict === "HOLDING_POSITION" || rsi?.verdict === "RISK_LOCKED") {
    notes.push(`DIV RSI60 ${rsi.verdict} 略過推播 (${mktKey})`)
  }

  const obvEntrySafeC = Math.min(Number(app.obv30Entry?.contracts || 0), Number(obv?.riskPlan?.maxContracts || 0))
  const obvArmedSafeC = Math.min(Number(app.obv30Armed?.contracts || 0), Number(obv?.riskPlan?.maxContracts || 0))
  if (app.obv30Entry && obvEntrySafeC > 0 && obv?.verdict === "LONG_BOS_SIGNAL") {
    if (!allowLockedAlerts && obv.riskPlan?.riskLocked) {
      notes.push(`DIV OBV30 風控鎖定 0 口略過 (${mktKey})`)
    } else {
      dispatches.push({
        kind: "signal",
        engine: "obv30",
        contracts: obvEntrySafeC,
        sigKey: `DIV|${mktKey}|OBV30|${app.obv30Entry.signalId || obv.latestBar?.label}|LONG_BOS_SIGNAL`,
        title:
          session === "night"
            ? "🚨 【夜盤 30m OBV 頸線突破做多】Neckline BOS（微台子倉）"
            : "🚨 【日盤 30m OBV 頸線突破做多】Neckline BOS（微台子倉）",
        sentNote: `DIV 推播 30m OBV 頸線突破做多 (${mktKey}, ${obvEntrySafeC}口)`,
      })
    }
  } else if (app.obv30Armed && obvArmedSafeC > 0 && obv?.verdict === "ARMED_BOS_WATCH" && divNotifyWatch) {
    dispatches.push({
      kind: "watch",
      engine: "obv30",
      contracts: obvArmedSafeC,
      sigKey: `DIV|${mktKey}|OBV30|${app.obv30Armed.signalId || obv.signalEvent?.confirmBar?.label}|ARMED_BOS_WATCH`,
      title: "ARMED_BOS_WATCH",
      sentNote: `DIV 推播 30m OBV 頸線蓄勢 (${mktKey}, 預留 ${obvArmedSafeC}口)`,
    })
  } else if (obv?.verdict === "HOLDING_POSITION" || obv?.verdict === "RISK_LOCKED") {
    notes.push(`DIV OBV30 ${obv.verdict} 略過推播 (${mktKey})`)
  }

  return { dispatches, notes }
}

async function loadDedup(env) {
  if (env.ALERT_STATE) {
    try {
      const parsed = await env.ALERT_STATE.get("sent_keys", { type: "json" })
      return pruneSentKeys(parsed || {}, 72)
    } catch {
      // fall back to memory
    }
  }
  return pruneSentKeys(memoryDedup, 72)
}

async function saveDedup(env, sentKeys, lastRunSummary) {
  memoryDedup = sentKeys
  if (env.ALERT_STATE) {
    try {
      await env.ALERT_STATE.put("sent_keys", JSON.stringify(sentKeys))
      if (lastRunSummary) {
        await env.ALERT_STATE.put("last_run", JSON.stringify(lastRunSummary))
      }
    } catch (e) {
      console.error("KV save error:", e?.message || e)
    }
  }
}

function isSSFMarketWindow(clock) {
  return clock.dow >= 1 && clock.dow <= 5 && clock.totalMin >= 8 * 60 + 55 && clock.totalMin <= 13 * 60 + 35
}

function isMXFMarketWindow(clock, includeNight) {
  if (clock.dow >= 1 && clock.dow <= 5 && clock.totalMin >= 8 * 60 + 50 && clock.totalMin <= 13 * 60 + 45) {
    return { active: true, session: "day" }
  }
  if (includeNight) {
    if (clock.dow >= 1 && clock.dow <= 5 && clock.totalMin >= 15 * 60) {
      return { active: true, session: "night" }
    }
    if (clock.dow >= 2 && clock.dow <= 6 && clock.totalMin <= 5 * 60 + 5) {
      return { active: true, session: "night" }
    }
  }
  return { active: false, session: "closed" }
}

function normalizeCustomTickersForRelay(rawCustom) {
  return Array.from(
    new Set(
      String(rawCustom || "")
        .split(/[\s,，;、]+/)
        .map((t) => t.trim())
        .filter(Boolean)
        .map((t) => {
          const hit = resolveSSFFromCatalog(t)
          return hit ? hit.cid : t.toUpperCase().replace(/[^A-Z0-9]/g, "")
        })
        .filter((t) => /^[A-Z0-9]{2,6}$/.test(t))
    )
  ).slice(0, 10)
}

export async function runScheduledScan(env, nowMs = Date.now()) {
  const clock = getTaipeiClock(nowMs)
  const creds = {
    discordWebhookUrl: String(env.DISCORD_WEBHOOK_URL || "").trim(),
    telegramBotToken: String(env.TELEGRAM_BOT_TOKEN || "").trim(),
    telegramChatId: String(env.TELEGRAM_CHAT_ID || "").trim(),
  }

  if (!creds.discordWebhookUrl && !(creds.telegramBotToken && creds.telegramChatId)) {
    return { ok: false, skipped: "no_channels", at: clock.iso }
  }

  const cfg = {
    enableSSF: envBool(env.ENABLE_SSF, true),
    enableMXF: envBool(env.ENABLE_MXF, true),
    enableDiv: envBool(env.ENABLE_DIV, true),
    ssfMode: String(env.SSF_MODE || "dynamic").toLowerCase() === "core" ? "core" : "dynamic",
    ssfPreset: String(env.SSF_PRESET || "v4_freq").toLowerCase(),
    ssfCustom: normalizeCustomTickersForRelay(env.SSF_CUSTOM_TICKERS || "").join(","),
    mxfMarket: String(env.MXF_MARKET || "mxf").toLowerCase(),
    mxfPreset: String(env.MXF_PRESET || "v4").toLowerCase(),
    mxfIncludeNight: envBool(env.MXF_INCLUDE_NIGHT, true),
    divMarket: String(env.DIV_MARKET || "tmf").toLowerCase(),
    divEngines: String(env.DIV_ENGINES || "rsi60,obv30").toLowerCase(),
    divNotifyWatch: envBool(env.DIV_NOTIFY_WATCH, true),
    notifyWatch: envBool(env.NOTIFY_WATCH, true),
    notifyCloseSummary: envBool(env.NOTIFY_CLOSE_SUMMARY, true),
    allowLockedAlerts: envBool(env.ALLOW_LOCKED_ALERTS, false),
  }

  const sentKeys = await loadDedup(env)
  const nowIso = new Date(nowMs).toISOString()
  // Exact 13:15 TPE close confirmation window (Cloudflare Cron fires at 13:15:00 ±1s; 13:13-13:25 safe window + daily dedup)
  const isCloseConfirm =
    clock.dow >= 1 &&
    clock.dow <= 5 &&
    clock.totalMin >= 13 * 60 + 13 &&
    clock.totalMin <= 13 * 60 + 25

  const notes = []
  let sentCount = 0

  // A. SSF Daily Swing Scan (Mon-Fri 08:55-13:35 TPE)
  if (cfg.enableSSF && isSSFMarketWindow(clock)) {
    try {
      const ssfData = await fetchSSFWithFallback(env, {
        mode: cfg.ssfMode,
        presetKey: cfg.ssfPreset,
        rawCustom: cfg.ssfCustom,
      })
      if (ssfData?.ok) {
        const items = ssfData.items || []
        if (isCloseConfirm && cfg.notifyCloseSummary) {
          const closeKey = `SSF|${clock.dateStr}|CLOSE_1315`
          if (!sentKeys[closeKey]) {
            const payload = buildSSFCloseSummaryPayload(ssfData)
            const res = await dispatchAlerts(creds, payload, "台股個股期貨 V4 掃描機器人")
            if (res.anySuccess) {
              sentCount += 1
              sentKeys[closeKey] = nowIso
              for (const it of items) {
                if (it.verdict === "LONG_SIGNAL" || it.verdict === "SHORT_SIGNAL") {
                  sentKeys[`SSF|${clock.dateStr}|${it.cid}|${it.verdict}`] = nowIso
                }
              }
              notes.push("SSF 13:15 尾盤確認已發送")
            }
          }
        } else {
          const rawBreakouts = items.filter(
            (it) =>
              (it.verdict === "LONG_SIGNAL" || it.verdict === "SHORT_SIGNAL") &&
              !sentKeys[`SSF|${clock.dateStr}|${it.cid}|${it.verdict}`]
          )
          const suppressed = rawBreakouts.filter((it) => !isActionableSSFBreakout(it, { allowLocked: cfg.allowLockedAlerts }))
          if (suppressed.length > 0) {
            notes.push(`SSF 鎖定/略過 ${suppressed.length} 檔: ${suppressed.map((it) => it.cid).join(",")}`)
          }
          const newBreakouts = rawBreakouts.filter((it) => isActionableSSFBreakout(it, { allowLocked: cfg.allowLockedAlerts }))
          if (newBreakouts.length > 0) {
            const payload = buildSSFBreakoutPayload(newBreakouts, clock.iso, ssfData.preset?.name || "V4")
            const res = await dispatchAlerts(creds, payload, "台股個股期貨 V4 掃描機器人")
            if (res.anySuccess) {
              sentCount += 1
              for (const it of newBreakouts) {
                sentKeys[`SSF|${clock.dateStr}|${it.cid}|${it.verdict}`] = nowIso
              }
              notes.push(`SSF 推播 ${newBreakouts.length} 檔新起爆`)
            }
          }

          if (cfg.notifyWatch) {
            const newWatches = items.filter(
              (it) =>
                it.verdict === "COMPRESSED_WATCH" &&
                !sentKeys[`SSF|${clock.dateStr}|${it.cid}|WATCH`]
            )
            if (newWatches.length > 0) {
              const payload = buildSSFWatchPayload(newWatches, clock.iso, ssfData.preset?.name || "V4")
              const res = await dispatchAlerts(creds, payload, "台股個股期貨 V4 掃描機器人")
              if (res.anySuccess) {
                sentCount += 1
                for (const it of newWatches) {
                  sentKeys[`SSF|${clock.dateStr}|${it.cid}|WATCH`] = nowIso
                }
                notes.push(`SSF 推播 ${newWatches.length} 檔蓄勢觀察`)
              }
            }
          }
        }
        if (notes.length === 0) notes.push(`SSF 掃描 ${items.length} 檔無新訊號`)
      }
    } catch (err) {
      notes.push(`SSF 錯誤: ${err?.message || err}`)
    }
  }

  // B. MXF 15m Scan (Day + Optional Night)
  const mxfSess = isMXFMarketWindow(clock, cfg.mxfIncludeNight)
  if (cfg.enableMXF && mxfSess.active) {
    try {
      const mxfData = await fetchMXFWithFallback(env, {
        market: cfg.mxfMarket,
        presetKey: cfg.mxfPreset,
      })
      if (mxfData?.ok) {
        const scan = mxfData.scan || {}
        if (isCloseConfirm && cfg.notifyCloseSummary) {
          const closeKey = `MXF|${clock.dateStr}|CLOSE_1315`
          if (!sentKeys[closeKey]) {
            const payload = buildMXFSummaryPayload(mxfData)
            const res = await dispatchAlerts(creds, payload, "小台指 MXF 15m V4 掃描機器人")
            if (res.anySuccess) {
              sentCount += 1
              sentKeys[closeKey] = nowIso
              notes.push("MXF 13:15 尾盤確認已發送")
            }
          }
        }

        if (scan.verdict === "LONG_SIGNAL" || scan.verdict === "SHORT_SIGNAL") {
          if (!cfg.allowLockedAlerts && scan.riskPlan?.riskLocked) {
            notes.push(`MXF 風控鎖定 0 口略過 (${cfg.mxfMarket})`)
          } else {
            const barLabel = scan.latestBar?.label || `${clock.dateStr} ${clock.hmStr}`
            const sigKey = `MXF|${barLabel}|${scan.verdict}`
            if (!sentKeys[sigKey]) {
              const payload = buildMXFSignalPayload(
                mxfData,
                mxfSess.session === "night"
                  ? "🚨 【夜盤 15m 起爆訊號】小台指 V4"
                  : "🚨 【日盤 15m 起爆訊號】小台指 V4"
              )
              const res = await dispatchAlerts(creds, payload, "小台指 MXF 15m V4 掃描機器人")
              if (res.anySuccess) {
                sentCount += 1
                sentKeys[sigKey] = nowIso
                notes.push(`MXF 推播 ${scan.verdict}`)
              }
            }
          }
        } else if (scan.verdict === "COMPRESSED_WATCH" && cfg.notifyWatch) {
          const bucket2h = Math.floor(clock.hh / 2)
          const watchKey = `MXF|${clock.dateStr}|${mxfSess.session}|H${bucket2h}|WATCH`
          if (!sentKeys[watchKey]) {
            const payload = buildMXFWatchPayload(mxfData)
            const res = await dispatchAlerts(creds, payload, "小台指 MXF 15m V4 掃描機器人")
            if (res.anySuccess) {
              sentCount += 1
              sentKeys[watchKey] = nowIso
              notes.push("MXF 推播 15m 蓄勢提醒")
            }
          }
        } else {
          notes.push(`MXF (${mxfSess.session}) ${scan.verdict || "PASS"}`)
        }
      }
    } catch (err) {
      notes.push(`MXF 錯誤: ${err?.message || err}`)
    }
  }

  // C. Causal Divergence Scan (60m RSI Immediate_2R + 30m OBV Neckline_BOS)
  if (cfg.enableDiv && mxfSess.active) {
    try {
      const risk = await loadCoreRiskState(env, nowMs)
      const storedState = await loadDivBarsState(env, cfg.divMarket)
      const divData = await runDivergenceScan({
        market: cfg.divMarket,
        engines: cfg.divEngines,
        capitalNtd: risk.capitalNtd,
        coreUsedMarginNtd: risk.coreUsedMarginNtd,
        staticMarginPerContractNtd: risk.staticMarginPerContractNtd,
        maxAccountMarginPct: risk.maxAccountMarginPct,
        riskStateInvalid: !risk.riskStateValid,
        riskLockReason: risk.riskLockReason,
        storedState,
        nowMs,
      })
      await saveDivBarsState(env, cfg.divMarket, divData.nextStoredState)

      const mktKey = cfg.divMarket.toUpperCase()
      const rsi = divData.engines?.rsi60
      const obv = divData.engines?.obv30
      const plan = decideDivCronAlerts(divData, {
        mktKey,
        session: mxfSess.session,
        allowLockedAlerts: cfg.allowLockedAlerts,
        divNotifyWatch: cfg.divNotifyWatch,
      })
      for (const note of plan.notes) notes.push(note)

      for (const item of plan.dispatches) {
        if (!sentKeys[item.sigKey]) {
          const payload =
            item.kind === "watch"
              ? buildDivWatchPayload(divData)
              : buildDivSignalPayload(divData, item.engine, item.title)
          const res = await dispatchAlerts(creds, payload, "微台指背離量化掃描機器人")
          if (res.anySuccess) {
            sentCount += 1
            sentKeys[item.sigKey] = nowIso
            notes.push(item.sentNote)
          }
        }
      }

      notes.push(`DIV (${mktKey}/${mxfSess.session}) RSI=${rsi?.verdict || "OFF"} OBV=${obv?.verdict || "OFF"} riskValid=${divData.riskControls?.riskStateValid}`)
    } catch (err) {
      notes.push(`DIV 錯誤: ${err?.message || err}`)
    }
  }

  const summary = {
    ok: true,
    at: clock.iso,
    sentCount,
    notes,
  }
  await saveDedup(env, sentKeys, summary)
  console.log("[cf-cron]", JSON.stringify(summary))
  return summary
}

function envPosNum(val, fallback) {
  const n = Number(val)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export async function buildDailyMA60QueryResponse(market = "tmf", env = {}, capitalOverride = null) {
  const mkt = ["tmf", "mxf", "txf"].includes(String(market || "").toLowerCase())
    ? String(market).toLowerCase()
    : "tmf"
  const capitalTwd =
    Number.isFinite(Number(capitalOverride)) && Number(capitalOverride) > 0
      ? Number(capitalOverride)
      : envPosNum(env.ACCOUNT_CAPITAL_TWD || env.ACCOUNT_CAPITAL_NTD, 1000000)
  const data = await runDailyMA60Scan({
    market: mkt,
    capitalTwd,
    maxLeverage: envPosNum(env.MAX_LEVERAGE, 2.0),
    riskPctPerTrade: envPosNum(env.RISK_PCT_PER_TRADE, 2.0),
    activeStopPrice: String(env.MA60_ACTIVE_STOP || "").trim() || null,
    activeEntryPrice: String(env.MA60_ACTIVE_ENTRY || "").trim() || null,
    phase: "close_confirm",
    allowTaifexLive: true,
  })
  const payload = buildDailyMA60Payload(data, `📡 【即時健檢】${data.product.label} 日線 MA60（v3.0 引擎①）`)
  return { embeds: payload.discordEmbeds }
}

export async function buildGlobal4HQueryResponse(symbol = "both", env = {}, accountUsdOverride = null) {
  const sym = String(symbol || "both").trim().toLowerCase()
  const instruments = sym === "mnq" ? ["mnq"] : sym === "mgc" ? ["mgc"] : ["mnq", "mgc"]
  const propAccountUsd =
    Number.isFinite(Number(accountUsdOverride)) && Number(accountUsdOverride) > 0
      ? Number(accountUsdOverride)
      : envPosNum(env.PROP_ACCOUNT_USD, 100000)
  const data = await runGlobal4HScan({
    instruments,
    propAccountUsd,
    riskPct2A: envPosNum(env.PROP_RISK_PCT_2A, 0.5),
    riskPct2B: envPosNum(env.PROP_RISK_PCT_2B, 0.35),
    mnqActiveStop2A: String(env.MNQ_ACTIVE_STOP_2A || "").trim() || null,
    mgcActiveStop2A: String(env.MGC_ACTIVE_STOP_2A || "").trim() || null,
  })
  const payload = buildGlobal4HPayload(data, {
    titleOverride: "📡 【即時健檢】海外 Dual 4H（MNQ/US100 ＋ MGC/XAUUSD · v3.0 引擎②）",
    includeModel2B: true,
  })
  return { embeds: payload.discordEmbeds }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "GET") {
      let lastRun = null
      if (env.ALERT_STATE) {
        try {
          lastRun = await env.ALERT_STATE.get("last_run", { type: "json" })
        } catch {
          // ignore
        }
      }
      return new Response(
        JSON.stringify({
          ok: true,
          version: "v3.0",
          service: "tw-futures-discord-bot",
          catalogCount: SSF_CATALOG.length,
          cronEnabled: true,
          lastCronRun: lastRun,
          commands: [
            "/ma60 [tmf|mxf|txf] [capital]",
            "/g4h [both|mnq|mgc] [account_usd]",
            "/q <名稱或代號>",
            "/ssf <代號>",
            "/mxf [mxf|tmf|txf]",
            "/div [tmf|mxf|txf] [engine]",
          ],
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

    if (interaction.type === 1) {
      return new Response(JSON.stringify({ type: 1 }), {
        headers: { "content-type": "application/json" },
      })
    }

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
            if (cmdName === "ma60") {
              reply = await buildDailyMA60QueryResponse(opts.market || "tmf", env, opts.capital)
            } else if (cmdName === "g4h") {
              reply = await buildGlobal4HQueryResponse(opts.symbol || "both", env, opts.account_usd)
            } else if (cmdName === "q") {
              reply = await buildUnifiedQueryResponse(opts.name, undefined, env)
            } else if (cmdName === "ssf") {
              reply = await buildSSFQueryResponse(opts.code, opts.preset || "v4_freq", env)
            } else if (cmdName === "mxf") {
              reply = await buildMXFQueryResponse(opts.market || "mxf", opts.preset || "v4", env)
            } else if (cmdName === "div") {
              reply = await buildDivQueryResponse(opts.market || "tmf", opts.engine || "rsi60,obv30", env)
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

      return new Response(JSON.stringify({ type: 5 }), {
        headers: { "content-type": "application/json" },
      })
    }

    return new Response(JSON.stringify({ type: 4, data: { content: "未知的互動類型" } }), {
      headers: { "content-type": "application/json" },
    })
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(runScheduledScan(env))
  },
}
