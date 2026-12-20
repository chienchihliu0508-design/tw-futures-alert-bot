import fs from "node:fs"
import path from "node:path"
import {
  dispatchAlerts,
  getTaipeiClock,
  pruneSentKeys,
} from "./notify.mjs"
import {
  buildMXFSignalPayload,
  buildMXFSummaryPayload,
  buildMXFWatchPayload,
  buildSSFBreakoutPayload,
  buildSSFCloseSummaryPayload,
  buildSSFWatchPayload,
  buildTestPayload,
} from "./formatters.mjs"
import { runSSFScan } from "./scan-ssf.mjs"
import { runMXFScan } from "./scan-mxf.mjs"
import {
  DEFAULT_CAPITAL_NTD,
  DEFAULT_RISK_PCT,
  isActionableSSFBreakout,
} from "./risk-sizing.mjs"

const STATE_FILE = path.resolve(process.cwd(), "state/sent-cache.json")

function envBool(name, fallback) {
  const raw = process.env[name]
  if (raw == null || raw.trim() === "") return fallback
  return !["0", "false", "no", "off"].includes(raw.trim().toLowerCase())
}

function envPositiveNum(name, fallback) {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function loadDedupState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, "utf8")
    const parsed = JSON.parse(raw)
    return {
      sentKeys: pruneSentKeys(parsed?.sentKeys || {}, 72),
      lastRunAt: parsed?.lastRunAt || null,
    }
  } catch {
    return { sentKeys: {}, lastRunAt: null }
  }
}

function saveDedupState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true })
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
}

function isSSFMarketWindow(clock) {
  // Mon-Fri 08:55 - 13:35 TPE
  return clock.dow >= 1 && clock.dow <= 5 && clock.totalMin >= 8 * 60 + 55 && clock.totalMin <= 13 * 60 + 35
}

function isMXFMarketWindow(clock, includeNight) {
  // Day session: Mon-Fri 08:50 - 13:45 TPE
  if (clock.dow >= 1 && clock.dow <= 5 && clock.totalMin >= 8 * 60 + 50 && clock.totalMin <= 13 * 60 + 45) {
    return { active: true, session: "day" }
  }
  if (includeNight) {
    // Night session: Mon-Fri 15:00 - 23:59 & Tue-Sat 00:00 - 05:05 TPE
    if (clock.dow >= 1 && clock.dow <= 5 && clock.totalMin >= 15 * 60) {
      return { active: true, session: "night" }
    }
    if (clock.dow >= 2 && clock.dow <= 6 && clock.totalMin <= 5 * 60 + 5) {
      return { active: true, session: "night" }
    }
  }
  return { active: false, session: "closed" }
}

async function main() {
  const runMode = (process.env.RUN_MODE || "auto").trim().toLowerCase()
  const clock = getTaipeiClock()

  const creds = {
    discordWebhookUrl: (process.env.DISCORD_WEBHOOK_URL || "").trim(),
    telegramBotToken: (process.env.TELEGRAM_BOT_TOKEN || "").trim(),
    telegramChatId: (process.env.TELEGRAM_CHAT_ID || "").trim(),
  }

  const cfg = {
    enableSSF: envBool("ENABLE_SSF", true),
    enableMXF: envBool("ENABLE_MXF", true),
    ssfMode: (process.env.SSF_MODE || "dynamic").trim().toLowerCase() === "core" ? "core" : "dynamic",
    ssfPreset: (process.env.SSF_PRESET || "v4_freq").trim().toLowerCase(),
    ssfCustom: (process.env.SSF_CUSTOM_TICKERS || "").trim(),
    mxfMarket: (process.env.MXF_MARKET || "mxf").trim().toLowerCase(),
    mxfPreset: (process.env.MXF_PRESET || "v4").trim().toLowerCase(),
    mxfIncludeNight: envBool("MXF_INCLUDE_NIGHT", true),
    notifyWatch: envBool("NOTIFY_WATCH", true),
    notifyCloseSummary: envBool("NOTIFY_CLOSE_SUMMARY", true),
    capitalNtd: envPositiveNum("ACCOUNT_CAPITAL_NTD", DEFAULT_CAPITAL_NTD),
    riskPct: envPositiveNum("RISK_PER_TRADE_PCT", DEFAULT_RISK_PCT),
    allowLockedAlerts: envBool("ALLOW_LOCKED_ALERTS", false),
  }

  const hasDiscord = Boolean(creds.discordWebhookUrl)
  const hasTelegram = Boolean(creds.telegramBotToken && creds.telegramChatId)
  console.log(`[alert-bot] Taipei: ${clock.iso} | mode=${runMode} | Discord=${hasDiscord} | Telegram=${hasTelegram}`)

  if (!hasDiscord && !hasTelegram) {
    console.log("[alert-bot] 尚未設定 DISCORD_WEBHOOK_URL 或 TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID，本次不發送推播。")
    if (runMode === "test") {
      console.error("請先於 GitHub Settings → Secrets and variables → Actions 新增至少一組推播密鑰。")
      process.exitCode = 1
    }
    return
  }

  const configSummary = [
    cfg.enableSSF ? `個股期貨(${cfg.ssfMode}/${cfg.ssfPreset}${cfg.ssfCustom ? `/自選:${cfg.ssfCustom}` : ""})` : "個股期貨(關)",
    cfg.enableMXF ? `台指15m(${cfg.mxfMarket.toUpperCase()}/${cfg.mxfPreset.toUpperCase()}${cfg.mxfIncludeNight ? "/含夜盤" : "/僅日盤"})` : "台指15m(關)",
    `風控預算(本金NT$${cfg.capitalNtd.toLocaleString()}/${(cfg.riskPct * 100).toFixed(2)}%)`,
  ].join(" ｜ ")

  // 1. Manual Connection Test
  if (runMode === "test") {
    const payload = buildTestPayload(clock.iso, configSummary)
    const res = await dispatchAlerts(creds, payload, "台股期貨雙站掃描機器人")
    console.log("[alert-bot] test dispatch:", JSON.stringify(res))
    if (!res.anySuccess) process.exitCode = 1
    return
  }

  // 2. Manual Live Summary Push (ignores off-hours & dedup)
  if (runMode === "summary_now") {
    if (cfg.enableSSF) {
      const ssfData = await runSSFScan({
        mode: cfg.ssfMode,
        presetKey: cfg.ssfPreset,
        rawCustom: cfg.ssfCustom,
        capitalNtd: cfg.capitalNtd,
        riskPct: cfg.riskPct,
      })
      const payload = buildSSFCloseSummaryPayload(ssfData, "📡 【手動即時掃描彙整】個股期貨日 K")
      const res = await dispatchAlerts(creds, payload, "台股個股期貨 V4 掃描機器人")
      console.log("[alert-bot] SSF summary_now:", JSON.stringify({ counts: ssfData.counts, res }))
    }
    if (cfg.enableMXF) {
      const mxfData = await runMXFScan({
        market: cfg.mxfMarket,
        presetKey: cfg.mxfPreset,
        capitalNtd: cfg.capitalNtd,
        riskPct: cfg.riskPct,
      })
      const payload = buildMXFSummaryPayload(mxfData, "📡 【手動即時盤面摘要】小台指 15 分 K")
      const res = await dispatchAlerts(creds, payload, "小台指 MXF 15m V4 掃描機器人")
      console.log("[alert-bot] MXF summary_now:", JSON.stringify({ verdict: mxfData.scan?.verdict, res }))
    }
    return
  }

  // 3. Scheduled Auto Mode (every 15 mins + 13:15 close confirmation)
  const state = loadDedupState()
  const nowIso = new Date().toISOString()
  // Note: GitHub Actions cron can lag 2-12 mins, so give 13:15 close confirmation a generous 13:10-13:34 TPE window (still sent strictly ONCE per day via dedup key!)
  const isCloseConfirmWindow =
    clock.dow >= 1 &&
    clock.dow <= 5 &&
    clock.totalMin >= 13 * 60 + 10 &&
    clock.totalMin <= 13 * 60 + 34

  // --- A. Individual Stock Futures (SSF Daily V4) ---
  if (cfg.enableSSF && isSSFMarketWindow(clock)) {
    try {
      const ssfData = await runSSFScan({
        mode: cfg.ssfMode,
        presetKey: cfg.ssfPreset,
        rawCustom: cfg.ssfCustom,
        capitalNtd: cfg.capitalNtd,
        riskPct: cfg.riskPct,
      })
      const items = ssfData.items || []
      console.log("[alert-bot] SSF scanned:", JSON.stringify(ssfData.counts))

      if (isCloseConfirmWindow && cfg.notifyCloseSummary) {
        const closeKey = `SSF|${clock.dateStr}|CLOSE_1315`
        if (!state.sentKeys[closeKey]) {
          const payload = buildSSFCloseSummaryPayload(ssfData)
          const res = await dispatchAlerts(creds, payload, "台股個股期貨 V4 掃描機器人")
          console.log("[alert-bot] SSF 13:15 close dispatch:", JSON.stringify(res))
          if (res.anySuccess) {
            state.sentKeys[closeKey] = nowIso
            for (const it of items) {
              if (it.verdict === "LONG_SIGNAL" || it.verdict === "SHORT_SIGNAL") {
                state.sentKeys[`SSF|${clock.dateStr}|${it.cid}|${it.verdict}`] = nowIso
              }
            }
          }
        }
      } else {
        const rawBreakouts = items.filter((it) => {
          if (it.verdict !== "LONG_SIGNAL" && it.verdict !== "SHORT_SIGNAL") return false
          return !state.sentKeys[`SSF|${clock.dateStr}|${it.cid}|${it.verdict}`]
        })
        const suppressed = rawBreakouts.filter((it) => !isActionableSSFBreakout(it, { allowLocked: cfg.allowLockedAlerts }))
        if (suppressed.length > 0) {
          console.log(
            "[alert-bot] SSF suppressed locked/illiquid breakouts:",
            suppressed.map((it) => `${it.cid}(${it.riskPlan?.lockReason || `spread=${it.spreadPct}% vol=${it.avgVol20}`})`).join(", ")
          )
        }
        const newBreakouts = rawBreakouts.filter((it) => isActionableSSFBreakout(it, { allowLocked: cfg.allowLockedAlerts }))
        if (newBreakouts.length > 0) {
          const payload = buildSSFBreakoutPayload(newBreakouts, clock.iso, ssfData.preset?.name || "V4")
          const res = await dispatchAlerts(creds, payload, "台股個股期貨 V4 掃描機器人")
          console.log("[alert-bot] SSF breakout dispatch:", newBreakouts.length, JSON.stringify(res))
          if (res.anySuccess) {
            for (const it of newBreakouts) {
              state.sentKeys[`SSF|${clock.dateStr}|${it.cid}|${it.verdict}`] = nowIso
            }
          }
        }

        if (cfg.notifyWatch) {
          const newWatches = items.filter((it) => {
            if (it.verdict !== "COMPRESSED_WATCH") return false
            return !state.sentKeys[`SSF|${clock.dateStr}|${it.cid}|WATCH`]
          })
          if (newWatches.length > 0) {
            const payload = buildSSFWatchPayload(newWatches, clock.iso, ssfData.preset?.name || "V4")
            const res = await dispatchAlerts(creds, payload, "台股個股期貨 V4 掃描機器人")
            console.log("[alert-bot] SSF watch dispatch:", newWatches.length, JSON.stringify(res))
            if (res.anySuccess) {
              for (const it of newWatches) {
                state.sentKeys[`SSF|${clock.dateStr}|${it.cid}|WATCH`] = nowIso
              }
            }
          }
        }
      }
    } catch (err) {
      console.error("[alert-bot] SSF scan error:", err?.message || err)
    }
  } else if (cfg.enableSSF) {
    console.log(`[alert-bot] SSF skipped (off-hours ${clock.hmStr} TPE)`)
  }

  // --- B. Mini-TAIEX 15m (MXF / TMF / TXF V4) ---
  const mxfSess = isMXFMarketWindow(clock, cfg.mxfIncludeNight)
  if (cfg.enableMXF && mxfSess.active) {
    try {
      const mxfData = await runMXFScan({
        market: cfg.mxfMarket,
        presetKey: cfg.mxfPreset,
        capitalNtd: cfg.capitalNtd,
        riskPct: cfg.riskPct,
      })
      const scan = mxfData.scan
      console.log(`[alert-bot] MXF (${mxfSess.session}) scanned: verdict=${scan.verdict} (${scan.passedCount}/${scan.totalGates})`)

      // 13:15 Day-Session Close Confirmation
      if (isCloseConfirmWindow && cfg.notifyCloseSummary) {
        const closeKey = `MXF|${clock.dateStr}|CLOSE_1315`
        if (!state.sentKeys[closeKey]) {
          const payload = buildMXFSummaryPayload(mxfData)
          const res = await dispatchAlerts(creds, payload, "小台指 MXF 15m V4 掃描機器人")
          console.log("[alert-bot] MXF 13:15 close dispatch:", JSON.stringify(res))
          if (res.anySuccess) state.sentKeys[closeKey] = nowIso
        }
      }

      // Immediate 15m Breakout Signal (suppressed if risk-locked at 0 contracts unless allowed)
      if (scan.verdict === "LONG_SIGNAL" || scan.verdict === "SHORT_SIGNAL") {
        if (!cfg.allowLockedAlerts && scan.riskPlan?.riskLocked) {
          console.log(`[alert-bot] MXF suppressed locked breakout (${cfg.mxfMarket}): ${scan.riskPlan.lockReason}`)
        } else {
          const barLabel = scan.latestBar?.label || `${clock.dateStr} ${clock.hmStr}`
          const sigKey = `MXF|${barLabel}|${scan.verdict}`
          if (!state.sentKeys[sigKey]) {
            const payload = buildMXFSignalPayload(
              mxfData,
              mxfSess.session === "night"
                ? "🚨 【夜盤 15m 起爆訊號】小台指 V4"
                : "🚨 【日盤 15m 起爆訊號】小台指 V4"
            )
            const res = await dispatchAlerts(creds, payload, "小台指 MXF 15m V4 掃描機器人")
            console.log("[alert-bot] MXF breakout dispatch:", JSON.stringify(res))
            if (res.anySuccess) state.sentKeys[sigKey] = nowIso
          }
        }
      } else if (scan.verdict === "COMPRESSED_WATCH" && cfg.notifyWatch) {
        const bucket2h = Math.floor(clock.hh / 2)
        const watchKey = `MXF|${clock.dateStr}|${mxfSess.session}|H${bucket2h}|WATCH`
        if (!state.sentKeys[watchKey]) {
          const payload = buildMXFWatchPayload(mxfData)
          const res = await dispatchAlerts(creds, payload, "小台指 MXF 15m V4 掃描機器人")
          console.log("[alert-bot] MXF watch dispatch:", JSON.stringify(res))
          if (res.anySuccess) state.sentKeys[watchKey] = nowIso
        }
      }
    } catch (err) {
      console.error("[alert-bot] MXF scan error:", err?.message || err)
    }
  } else if (cfg.enableMXF) {
    console.log(`[alert-bot] MXF skipped (off-hours ${clock.hmStr} TPE)`)
  }

  state.lastRunAt = clock.iso
  saveDedupState(state)
}

main().catch((err) => {
  console.error("[alert-bot] fatal:", err)
  process.exitCode = 1
})
