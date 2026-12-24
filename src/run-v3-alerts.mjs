import fs from "node:fs"
import path from "node:path"
import { dispatchAlerts, getTaipeiClock, pruneSentKeys } from "./notify.mjs"
import { runDailyMA60Scan } from "./scan-tx-daily-ma60.mjs"
import { runGlobal4HScan } from "./scan-global-4h.mjs"
import { buildDailyMA60Payload, buildGlobal4HPayload, buildV3TestPayload } from "./formatters-v3.mjs"

const STATE_FILE = path.resolve(process.cwd(), "state/v3-sent-cache.json")

function envBool(name, fallback) {
  const raw = process.env[name]
  if (raw == null || raw.trim() === "") return fallback
  return !["0", "false", "no", "off"].includes(raw.trim().toLowerCase())
}

function envNum(name, fallback) {
  const raw = process.env[name]
  if (raw == null || raw.trim() === "") return fallback
  const n = Number(raw.trim())
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function loadDedupState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, "utf8")
    const parsed = JSON.parse(raw)
    return {
      sentKeys: pruneSentKeys(parsed?.sentKeys || {}, 96),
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

/**
 * 台灣引擎 ①（日線 MA60）台北時間推播視窗：
 * - open_lock：週一～五 08:45–09:20 TPE
 * - close_confirm：週一～五 13:45–14:35 TPE
 */
export function getTaiwanMA60Window(clock) {
  if (clock.dow < 1 || clock.dow > 5) return null
  if (clock.totalMin >= 8 * 60 + 45 && clock.totalMin <= 9 * 60 + 20) return "open_lock"
  if (clock.totalMin >= 13 * 60 + 45 && clock.totalMin <= 14 * 60 + 35) return "close_confirm"
  return null
}

/**
 * 海外引擎 ②（Dual 4H Globex 18:00 EST 錨定）檢查視窗：
 * 4H 收盤於台北時間 03:00 / 07:00 / 11:00 / 15:00 / 19:00 / 23:00。
 * 週六 06:00 TPE 後至週一 06:55 TPE 為 Globex 休市期，不掃描。
 */
export function getGlobal4HWindow(clock) {
  // Saturday >= 06:00 TPE or Sunday all day or Monday < 07:00 TPE => CME closed
  if (clock.dow === 6 && clock.totalMin >= 6 * 60) return { active: false, isDailyDigest: false }
  if (clock.dow === 0) return { active: false, isDailyDigest: false }
  if (clock.dow === 1 && clock.totalMin < 7 * 60) return { active: false, isDailyDigest: false }

  const closeHours = [3, 7, 11, 15, 19, 23]
  const inBarCloseWindow = closeHours.some((h) => {
    const start = h * 60
    return clock.totalMin >= start && clock.totalMin <= start + 40
  })

  // Daily calm digest at 19:00-19:45 TPE (Mon-Fri, right before US evening session)
  const isDailyDigest =
    clock.dow >= 1 && clock.dow <= 5 && clock.totalMin >= 19 * 60 && clock.totalMin <= 19 * 60 + 45

  return { active: inBarCloseWindow || isDailyDigest, isDailyDigest }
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
    // Engine 1: Taiwan Daily MA60 Long-Only (PF 3.04 / 2.43)
    enableTwMa60: envBool("ENABLE_TW_MA60", true),
    ma60Market: (process.env.MA60_MARKET || "tmf").trim().toLowerCase(),
    capitalTwd: envNum("ACCOUNT_CAPITAL_TWD", 1000000),
    maxLeverage: envNum("MAX_LEVERAGE", 2.0),
    riskPctPerTrade: envNum("RISK_PCT_PER_TRADE", 2.0),
    ma60ActiveStop: (process.env.MA60_ACTIVE_STOP || "").trim() || null,
    ma60ActiveEntry: (process.env.MA60_ACTIVE_ENTRY || "").trim() || null,

    // Engine 2: Overseas Dual 4H (MNQ/US100 + MGC/XAUUSD, 5/5 PASS)
    enableGlobal4H: envBool("ENABLE_GLOBAL_4H", true),
    propAccountUsd: envNum("PROP_ACCOUNT_USD", 100000),
    propRiskPct2A: envNum("PROP_RISK_PCT_2A", 0.5),
    propRiskPct2B: envNum("PROP_RISK_PCT_2B", 0.35),
    includeModel2B: envBool("GLOBAL_4H_INCLUDE_2B", true),
    notifyAll4HBars: envBool("GLOBAL_4H_NOTIFY_ALL_BARS", false),
    mnqCfdUsdPerPt: envNum("MNQ_CFD_USD_PER_PT", 1.0),
    mgcCfdUsdPerPt: envNum("MGC_CFD_USD_PER_PT", 100.0),
    mnqActiveStop2A: (process.env.MNQ_ACTIVE_STOP_2A || "").trim() || null,
    mgcActiveStop2A: (process.env.MGC_ACTIVE_STOP_2A || "").trim() || null,
    mnqActiveStop2B: (process.env.MNQ_ACTIVE_STOP_2B || "").trim() || null,
    mgcActiveStop2B: (process.env.MGC_ACTIVE_STOP_2B || "").trim() || null,
  }

  const hasDiscord = Boolean(creds.discordWebhookUrl)
  const hasTelegram = Boolean(creds.telegramBotToken && creds.telegramChatId)
  console.log(
    `[v3-alerts] Taipei=${clock.iso} | mode=${runMode} | TW_MA60=${cfg.enableTwMa60}(${cfg.ma60Market.toUpperCase()}) | GLOBAL_4H=${cfg.enableGlobal4H}(US$${cfg.propAccountUsd}) | Discord=${hasDiscord} | Telegram=${hasTelegram}`
  )

  if (!hasDiscord && !hasTelegram) {
    console.log("[v3-alerts] 尚未設定 DISCORD_WEBHOOK_URL 或 TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID，本次不發送推播。")
    if (runMode === "test") process.exitCode = 1
    return
  }

  const configSummary = [
    cfg.enableTwMa60
      ? `引擎① 台指日線MA60(${cfg.ma60Market.toUpperCase()}/NT$${cfg.capitalTwd.toLocaleString()}/${cfg.maxLeverage}x/${cfg.riskPctPerTrade}%)`
      : "引擎① 台指日線MA60(關)",
    cfg.enableGlobal4H
      ? `引擎② 海外Dual4H(MNQ+MGC/US$${cfg.propAccountUsd.toLocaleString()}/2A:${cfg.propRiskPct2A}%${cfg.includeModel2B ? `/2B:${cfg.propRiskPct2B}%` : ""})`
      : "引擎② 海外Dual4H(關)",
  ].join(" ｜ ")

  // 1. Test push
  if (runMode === "test") {
    const payload = buildV3TestPayload(clock.iso, configSummary)
    const res = await dispatchAlerts(creds, payload, "v3.0 雙核心實證推播機器人")
    console.log("[v3-alerts] test:", JSON.stringify(res))
    if (!res.anySuccess) process.exitCode = 1
    return
  }

  // 2. Manual modes (summary_now / tw_open_lock / tw_close_confirm / global_4h_now)
  if (["summary_now", "tw_open_lock", "tw_close_confirm", "global_4h_now"].includes(runMode)) {
    if (cfg.enableTwMa60 && runMode !== "global_4h_now") {
      const phase = runMode === "tw_open_lock" ? "open_lock" : "close_confirm"
      const titleOverride =
        runMode === "summary_now"
          ? `📡 【手動健檢】${cfg.ma60Market.toUpperCase()} 日線 MA60（v3.0 引擎①）`
          : null
      const twData = await runDailyMA60Scan({
        market: cfg.ma60Market,
        capitalTwd: cfg.capitalTwd,
        maxLeverage: cfg.maxLeverage,
        riskPctPerTrade: cfg.riskPctPerTrade,
        activeStopPrice: cfg.ma60ActiveStop,
        activeEntryPrice: cfg.ma60ActiveEntry,
        phase,
      })
      const payload = buildDailyMA60Payload(twData, titleOverride)
      const res = await dispatchAlerts(creds, payload, "v3.0 引擎① 台指日線 MA60")
      console.log("[v3-alerts] TW MA60 manual:", JSON.stringify({ phase, signal: twData.eodSignal, res }))
      if (!res.anySuccess) process.exitCode = 1
    }

    if (cfg.enableGlobal4H && (runMode === "summary_now" || runMode === "global_4h_now")) {
      const g4hData = await runGlobal4HScan({
        propAccountUsd: cfg.propAccountUsd,
        riskPct2A: cfg.propRiskPct2A,
        riskPct2B: cfg.propRiskPct2B,
        mnqCfdUsdPerPt: cfg.mnqCfdUsdPerPt,
        mgcCfdUsdPerPt: cfg.mgcCfdUsdPerPt,
        mnqActiveStop2A: cfg.mnqActiveStop2A,
        mgcActiveStop2A: cfg.mgcActiveStop2A,
        mnqActiveStop2B: cfg.mnqActiveStop2B,
        mgcActiveStop2B: cfg.mgcActiveStop2B,
      })
      const payload = buildGlobal4HPayload(g4hData, {
        titleOverride: "📡 【手動健檢】海外 Dual 4H（MNQ/US100 ＋ MGC/XAUUSD · v3.0 引擎②）",
        includeModel2B: cfg.includeModel2B,
      })
      const res = await dispatchAlerts(creds, payload, "v3.0 引擎② 海外 Dual 4H")
      console.log(
        "[v3-alerts] Global 4H manual:",
        JSON.stringify({
          instruments: g4hData.results.map((r) => ({ id: r.product.id, s2a: r.model2A.signal, s2b: r.model2B.signal })),
          res,
        })
      )
      if (!res.anySuccess) process.exitCode = 1
    }
    return
  }

  // 3. Scheduled Auto Mode
  const state = loadDedupState()
  const nowIso = new Date().toISOString()

  // --- Engine 1: Taiwan Daily MA60 ---
  if (cfg.enableTwMa60) {
    const twPhase = getTaiwanMA60Window(clock)
    if (twPhase) {
      const dedupKey = `V3_TW_MA60|${cfg.ma60Market.toUpperCase()}|${clock.dateStr}|${twPhase.toUpperCase()}`
      if (!state.sentKeys[dedupKey]) {
        try {
          const twData = await runDailyMA60Scan({
            market: cfg.ma60Market,
            capitalTwd: cfg.capitalTwd,
            maxLeverage: cfg.maxLeverage,
            riskPctPerTrade: cfg.riskPctPerTrade,
            activeStopPrice: cfg.ma60ActiveStop,
            activeEntryPrice: cfg.ma60ActiveEntry,
            phase: twPhase,
          })
          const payload = buildDailyMA60Payload(twData)
          const res = await dispatchAlerts(creds, payload, "v3.0 引擎① 台指日線 MA60")
          console.log(`[v3-alerts] TW MA60 (${twPhase}):`, JSON.stringify({ signal: twData.eodSignal, res }))
          if (res.anySuccess) state.sentKeys[dedupKey] = nowIso
        } catch (err) {
          console.error("[v3-alerts] TW MA60 error:", err?.message || err)
          process.exitCode = 1
        }
      } else {
        console.log(`[v3-alerts] TW MA60 (${twPhase}) already sent (${dedupKey}).`)
      }
    }
  }

  // --- Engine 2: Overseas Dual 4H (MNQ + MGC) ---
  if (cfg.enableGlobal4H) {
    const gWin = getGlobal4HWindow(clock)
    if (gWin.active) {
      try {
        const g4hData = await runGlobal4HScan({
          propAccountUsd: cfg.propAccountUsd,
          riskPct2A: cfg.propRiskPct2A,
          riskPct2B: cfg.propRiskPct2B,
          mnqCfdUsdPerPt: cfg.mnqCfdUsdPerPt,
          mgcCfdUsdPerPt: cfg.mgcCfdUsdPerPt,
          mnqActiveStop2A: cfg.mnqActiveStop2A,
          mgcActiveStop2A: cfg.mgcActiveStop2A,
          mnqActiveStop2B: cfg.mnqActiveStop2B,
          mgcActiveStop2B: cfg.mgcActiveStop2B,
        })

        // Check for ANY new urgent signal (new 2A/2B entry, exit, or active stop breach/trail raise)
        const newUrgentKeys = []
        for (const r of g4hData.results) {
          const id = r.product.id.toUpperCase()
          const barId = r.latestClosed4H.tsMs
          if (r.model2A.isUrgent || r.model2A.activeStopAlert?.canRaise) {
            const k = `V3_G4H|${id}|2A|${barId}|${r.model2A.signal}|${r.model2A.activeStopAlert?.triggered ? "STOP" : r.model2A.activeStopAlert?.canRaise ? "RAISE" : "SIG"}`
            if (!state.sentKeys[k]) newUrgentKeys.push(k)
          }
          if (cfg.includeModel2B && r.model2B.isUrgent) {
            const k = `V3_G4H|${id}|2B|${barId}|${r.model2B.signal}|${r.model2B.activeStopAlert?.triggered ? "STOP" : "SIG"}`
            if (!state.sentKeys[k]) newUrgentKeys.push(k)
          }
        }

        const digestKey = `V3_G4H|${clock.dateStr}|DIGEST_1900`
        const barKey = `V3_G4H|ALL|${g4hData.results[0]?.latestClosed4H?.tsMs || clock.dateStr}`
        const shouldSendDigest = gWin.isDailyDigest && !state.sentKeys[digestKey]
        const shouldSendAllBar = cfg.notifyAll4HBars && !state.sentKeys[barKey]

        if (newUrgentKeys.length > 0 || shouldSendDigest || shouldSendAllBar) {
          const payload = buildGlobal4HPayload(g4hData, {
            includeModel2B: cfg.includeModel2B,
          })
          const res = await dispatchAlerts(creds, payload, "v3.0 引擎② 海外 Dual 4H")
          console.log(
            "[v3-alerts] Global 4H dispatch:",
            JSON.stringify({ urgent: newUrgentKeys.length, digest: shouldSendDigest, res })
          )
          if (res.anySuccess) {
            for (const k of newUrgentKeys) state.sentKeys[k] = nowIso
            if (shouldSendDigest) state.sentKeys[digestKey] = nowIso
            if (shouldSendAllBar) state.sentKeys[barKey] = nowIso
          }
        } else {
          console.log("[v3-alerts] Global 4H scanned: no new urgent signals (keeping notifications quiet).")
        }
      } catch (err) {
        console.error("[v3-alerts] Global 4H error:", err?.message || err)
        process.exitCode = 1
      }
    }
  }

  state.lastRunAt = clock.iso
  saveDedupState(state)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error("[v3-alerts] fatal:", err)
    process.exitCode = 1
  })
}
