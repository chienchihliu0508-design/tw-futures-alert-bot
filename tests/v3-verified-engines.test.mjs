import test from "node:test"
import assert from "node:assert/strict"
import {
  buildContinuousDayBars,
  calculateInitialStop,
  calculatePositionSizing,
  DAILY_MA60_PRODUCTS,
  decodeTaifexContractYYYYMM,
  evaluateDailyMA60,
  getThirdWednesdayDateStr,
  mergeLiveDayBar,
} from "../src/scan-tx-daily-ma60.mjs"
import {
  calculateGlobal4HSizing,
  evaluateCausalDailyMA60,
  evaluateGlobal4HInstrument,
  getGlobex4HBucketStartMs,
  getGlobexTradeDate,
  GLOBAL_4H_PRODUCTS,
  resample1HToGlobex4H,
} from "../src/scan-global-4h.mjs"
import { buildDailyMA60Payload, buildGlobal4HPayload, buildV3TestPayload } from "../src/formatters-v3.mjs"
import { getGlobal4HWindow, getTaiwanMA60Window } from "../src/run-v3-alerts.mjs"

// ============================================================================
// Engine 1: Taiwan Futures Daily MA60 Long-Only (9Y PF 2.43 / 10Y R-PF 3.04)
// ============================================================================

test("Engine 1: TAIFEX 3rd Wednesday expiry and symbol decoding", () => {
  assert.equal(getThirdWednesdayDateStr("202610"), "2026-10-21")
  assert.equal(getThirdWednesdayDateStr("202611"), "2026-11-18")
  assert.equal(getThirdWednesdayDateStr("202612"), "2026-12-16")
  assert.equal(decodeTaifexContractYYYYMM("TMFA7-F", "2026-12-24"), "202701")
  assert.equal(decodeTaifexContractYYYYMM("MXFL6-F", "2026-12-15"), "202612")
})

test("Engine 1: causal roll + Panama back-adjustment + settlement morning live merge", () => {
  const rows = [
    { date: "2026-12-15", contract_date: "202612", open: 36000, max: 36100, min: 35900, close: 36050, volume: 200000, trading_session: "position" },
    { date: "2026-12-15", contract_date: "202701", open: 36100, max: 36200, min: 36000, close: 36150, volume: 120000, trading_session: "position" },
    { date: "2026-12-15", contract_date: "202612", open: 35000, max: 35100, min: 34900, close: 35000, volume: 999999, trading_session: "after_market" },
    { date: "2026-12-16", contract_date: "202612", open: 36060, max: 36120, min: 36000, close: 36080, volume: 150000, trading_session: "position" },
    { date: "2026-12-16", contract_date: "202701", open: 36160, max: 36300, min: 36100, close: 36250, volume: 220000, trading_session: "position" },
  ]
  const { bars, rolls } = buildContinuousDayBars(rows)
  assert.equal(bars.length, 2)
  assert.equal(rolls[0].gap, 100)
  assert.equal(bars[0].close, 36150)
  assert.equal(bars[1].close, 36250)

  // Settlement morning live bar before FinMind settles day 2
  const hist1 = [{ date: "2026-12-15", contract: "202612", open: 36000, high: 36100, low: 35900, close: 36050, volume: 200000 }]
  const merged = mergeLiveDayBar(
    hist1,
    { symbolId: "TMFA7-F", date: "2026-12-16", open: 36200, high: 36300, low: 36100, close: 36250, refPrice: 36150, volume: 50000 },
    rows
  )
  assert.equal(merged[0].close, 36150)
  assert.equal(merged[1].contract, "202701")
})

test("Engine 1: stop formula min(2xATR14, 5%) and NT$1M 2x leverage sizing", () => {
  const normal = calculateInitialStop(30000, 450)
  assert.equal(normal.stopDist, 900)
  assert.equal(normal.capRule, "2.0×ATR14")

  const capped = calculateInitialStop(38000, 1600)
  assert.equal(capped.stopDist, 1900)
  assert.equal(capped.capRule, "5% 硬上限")

  const sizing = calculatePositionSizing({
    entryPrice: 38000,
    stopDist: 1900,
    pointValue: 10,
    capitalTwd: 1000000,
    maxLeverage: 2.0,
    riskPctPerTrade: 2.0,
  })
  assert.equal(sizing.maxLotsByLeverage, 5)
  assert.equal(sizing.recommendedLots, 1)
  assert.equal(sizing.overRiskWarning, false)

  const tightLock = calculatePositionSizing({
    entryPrice: 38000,
    stopDist: 1900,
    pointValue: 10,
    capitalTwd: 1000000,
    maxLeverage: 2.0,
    riskPctPerTrade: 1.0,
  })
  assert.equal(tightLock.recommendedLots, 0)
  assert.equal(tightLock.overRiskWarning, true)
})

test("Engine 1: MA60 signals, gap stop alert, and v3 formatter output", () => {
  const downCloses = [...Array(63).fill(30000), 31000, 29000]
  const bars = downCloses.map((c, idx) => ({
    date: `2026-01-${String(idx + 1).padStart(2, "0")}`,
    contract: "202603",
    open: c - 20,
    high: c + 200,
    low: c - 200,
    close: c,
    volume: 100000,
  }))
  const ev = evaluateDailyMA60(bars, {
    product: DAILY_MA60_PRODUCTS.tmf,
    activeStopPrice: 29500,
    activeEntryPrice: 30800,
  })
  assert.equal(ev.eodSignal, "EXIT_LONG_NEXT_OPEN")
  assert.equal(ev.activeStopAlert.triggered, true)
  assert.equal(ev.activeStopAlert.type, "GAP_STOP")

  const payload = buildDailyMA60Payload(ev)
  assert.equal(payload.discordEmbeds.length, 1)
  assert.match(payload.telegramHtml, /跳空觸發硬停損/)
})

// ============================================================================
// Engine 2: Overseas Dual 4H (MNQ/US100 + MGC/XAUUSD · 10Y 5/5 PASS)
// ============================================================================

test("Engine 2: Globex 18:00 EST anchoring and anti-repaint closed 4H separation", () => {
  // 2026-12-23 23:00 UTC = 18:00 EST => starts Globex date 2026-12-24
  const startUtc = Date.UTC(2026, 11, 23, 23, 0, 0)
  assert.equal(getGlobexTradeDate(startUtc), "2026-12-24")
  assert.equal(getGlobex4HBucketStartMs(startUtc + 2 * 3600 * 1000), startUtc)

  const bars1H = [
    { tsMs: startUtc, open: 100, high: 105, low: 98, close: 102, volume: 10 },
    { tsMs: startUtc + 3600e3, open: 102, high: 110, low: 101, close: 108, volume: 15 },
    { tsMs: startUtc + 2 * 3600e3, open: 108, high: 109, low: 103, close: 104, volume: 12 },
    { tsMs: startUtc + 3 * 3600e3, open: 104, high: 107, low: 100, close: 106, volume: 20 },
    // Next 4H bar currently forming (2026-12-24 03:00 UTC .. 07:00 UTC)
    { tsMs: startUtc + 4 * 3600e3, open: 106, high: 112, low: 105, close: 111, volume: 5 },
  ]
  const nowInsideSecondBar = startUtc + 5 * 3600e3
  const { closedBars, formingBar } = resample1HToGlobex4H(bars1H, nowInsideSecondBar)
  assert.equal(closedBars.length, 1)
  assert.equal(closedBars[0].open, 100)
  assert.equal(closedBars[0].high, 110)
  assert.equal(closedBars[0].low, 98)
  assert.equal(closedBars[0].close, 106)
  assert.equal(formingBar.open, 106)
  assert.equal(formingBar.close, 111)
})

test("Engine 2: strictly causal Daily MA60 ignores current Globex date bar", () => {
  const daily = []
  for (let i = 0; i < 65; i++) {
    const dt = new Date(Date.UTC(2026, 7, 1 + i))
    const dStr = dt.toISOString().slice(0, 10)
    daily.push({ date: dStr, close: 20000 + i * 10 })
  }
  const lastDate = daily[daily.length - 1].date
  // Even if today's incomplete bar crashed to 1, strict causal filter (< lastDate) excludes it!
  daily[daily.length - 1].close = 1
  const filter = evaluateCausalDailyMA60(daily, lastDate)
  assert.equal(filter.isBullish, true)
  assert.ok(filter.date < lastDate)
})

test("Engine 2: Dual 4H 2A breakout, 2B MA60, Swing Prop CFD sizing, and Chandelier raise alert", () => {
  const dailyBars = []
  for (let i = 0; i < 70; i++) {
    const dt = new Date(Date.UTC(2026, 8, 1 + i))
    dailyBars.push({ date: dt.toISOString().slice(0, 10), close: 3000 + i * 5 })
  }
  const baseTs = Date.UTC(2026, 10, 10, 23, 0, 0)
  const closedBars4H = []
  for (let i = 0; i < 65; i++) {
    const tsMs = baseTs + i * 4 * 3600e3
    const base = 3500
    const isLast = i === 64
    closedBars4H.push({
      tsMs,
      endMs: tsMs + 4 * 3600e3,
      globexDate: "2026-11-20",
      labelUtc: `bar-${i}`,
      labelTpe: `bar-${i}-TPE`,
      open: isLast ? 3510 : base,
      high: isLast ? 3620 : base + 20,
      low: isLast ? 3505 : base - 20,
      close: isLast ? 3610 : base, // cleanly breaks prev 20K high (3520) and crosses above 4H MA60 (3500)
      subBars: 4,
    })
  }

  const ev = evaluateGlobal4HInstrument({
    product: GLOBAL_4H_PRODUCTS.mgc,
    closedBars4H,
    dailyBars,
    propAccountUsd: 100000,
    riskPct2A: 0.5,
    riskPct2B: 0.35,
    activeStop2A: 3400, // well below new chandelier (~3480) => should prompt trail raise!
  })

  assert.equal(ev.dailyFilter.isBullish, true)
  assert.equal(ev.model2A.signal, "NEW_LONG_ENTRY")
  assert.equal(ev.model2A.isUrgent, true)
  assert.equal(ev.model2A.activeStopAlert.canRaise, true)
  assert.equal(ev.model2B.signal, "NEW_LONG_ENTRY")
  assert.equal(ev.model2B.isUrgent, true)
  // Verify Swing Prop CFD 2-decimal lot sizing & CME Micro minimum account warning
  assert.ok(ev.model2A.sizing.cfdLots > 0)
  assert.ok(ev.model2A.sizing.cfdActualRiskUsd <= 500)

  const sizingMnq = calculateGlobal4HSizing({
    entryPrice: 28000,
    stopDist: 400,
    product: GLOBAL_4H_PRODUCTS.mnq,
    propAccountUsd: 100000,
    riskPct: 0.5,
  })
  assert.equal(sizingMnq.cfdLots, 1.25) // $500 / ($400 * $1/pt) = 1.25 lots US100
  assert.equal(sizingMnq.microLots, 0) // 1 MNQ = $800 risk > $500 budget!
  assert.equal(sizingMnq.minAccountFor1MicroUsd, 160000)

  const payload = buildGlobal4HPayload({
    ok: true,
    scannedAt: "2026-12-24 19:05 TPE",
    results: [ev],
    errors: [],
    hasUrgent2A: true,
    hasUrgent2B: true,
  })
  assert.equal(payload.discordEmbeds.length, 1)
  assert.match(payload.telegramHtml, /2A 新多頭起爆/)
  assert.match(payload.discordContent, /MGC 2A: NEW_LONG_ENTRY/)
})

test("v3.0 schedule windows (including GitHub Actions cron jitter tolerance) and test payload", () => {
  assert.equal(getTaiwanMA60Window({ dow: 4, totalMin: 8 * 60 + 47 }), "open_lock")
  assert.equal(getTaiwanMA60Window({ dow: 4, totalMin: 10 * 60 + 15 }), "open_lock")
  assert.equal(getTaiwanMA60Window({ dow: 4, totalMin: 13 * 60 + 47 }), "close_confirm")
  assert.equal(getTaiwanMA60Window({ dow: 4, totalMin: 15 * 60 + 20 }), "close_confirm")
  assert.equal(getTaiwanMA60Window({ dow: 4, totalMin: 19 * 60 + 47 }), null)
  assert.equal(getTaiwanMA60Window({ dow: 6, totalMin: 8 * 60 + 47 }), null)

  assert.deepEqual(getGlobal4HWindow({ dow: 4, totalMin: 19 * 60 + 5 }), { active: true, isDailyDigest: true })
  // Real-world GitHub cron delays observed on 2026-12-24: 16:07, 19:47, 23:48 TPE
  assert.deepEqual(getGlobal4HWindow({ dow: 4, totalMin: 16 * 60 + 7 }), { active: true, isDailyDigest: false })
  assert.deepEqual(getGlobal4HWindow({ dow: 4, totalMin: 19 * 60 + 47 }), { active: true, isDailyDigest: true })
  assert.deepEqual(getGlobal4HWindow({ dow: 4, totalMin: 23 * 60 + 48 }), { active: true, isDailyDigest: false })
  assert.deepEqual(getGlobal4HWindow({ dow: 4, totalMin: 7 * 60 + 5 }), { active: true, isDailyDigest: false })
  assert.deepEqual(getGlobal4HWindow({ dow: 1, totalMin: 6 * 60 + 30 }), { active: false, isDailyDigest: false })
  assert.deepEqual(getGlobal4HWindow({ dow: 0, totalMin: 19 * 60 + 5 }), { active: false, isDailyDigest: false })
  assert.deepEqual(getGlobal4HWindow({ dow: 6, totalMin: 10 * 60 }), { active: false, isDailyDigest: false })

  const testPayload = buildV3TestPayload("2026-12-24 13:30:00 +08:00", "引擎① + 引擎②")
  assert.match(testPayload.telegramHtml, /v3\.0 雙核心實證推播引擎/)
})

test("MT5 EA (mt5/FTMO_Dual4H_v3.mq5): syntax balance, MQL5 rules, and FTMO safety guardrails", async () => {
  const fs = await import("node:fs")
  const path = await import("node:path")
  const src = fs.readFileSync(path.resolve(process.cwd(), "mt5/FTMO_Dual4H_v3.mq5"), "utf8")

  // 1. Balanced braces and parentheses (stripping line comments and string literals)
  const stripped = src
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/\/\/[^\n]*/g, "")
  let braces = 0
  let parens = 0
  for (const ch of stripped) {
    if (ch === "{") braces++
    else if (ch === "}") braces--
    else if (ch === "(") parens++
    else if (ch === ")") parens--
    assert.ok(braces >= 0, "Unmatched closing brace in MQL5")
    assert.ok(parens >= 0, "Unmatched closing paren in MQL5")
  }
  assert.equal(braces, 0, "Braces must be balanced")
  assert.equal(parens, 0, "Parentheses must be balanced")

  // 2. Pure 7-bit ASCII (zero codepage garbling on Windows MetaEditor) & zero MQL4 legacy APIs
  assert.doesNotMatch(src, /[^\x00-\x7F]/)
  assert.doesNotMatch(src, /#property\s+strict/)
  assert.doesNotMatch(src, /\bOrderSend\s*\(/)
  assert.doesNotMatch(src, /\bMarketInfo\s*\(/)

  // 3. MQL5 input inline comments must not exceed 63 chars
  for (const line of src.split("\n")) {
    if (/^\s*input\s+(?!group\b)/.test(line) && line.includes("//")) {
      const comment = line.split("//")[1].trim()
      assert.ok(comment.length <= 63, `Input comment > 63 chars: ${comment}`)
    }
  }

  // 4. Required FTMO guardrails & strict causal shift=1 lookups
  assert.match(src, /CopyRates\(_Symbol,\s*PERIOD_D1,\s*1,\s*1/)
  assert.match(src, /CopyBuffer\(g_handleD1MA60,\s*0,\s*1,\s*1/)
  assert.match(src, /InpRiskPct\s*>\s*1\.0/)
  assert.match(src, /InpMaxDailyLossBlockPct\s*=\s*2\.50/)
  assert.match(src, /InpMaxTotalLossBlockPct\s*=\s*7\.00/)
  assert.match(src, /IsFridayPreCloseBlocked/)
  assert.match(src, /MathFloor\(rawLots\s*\/\s*volStep\)/)
  assert.match(src, /MODEL_2A_BREAKOUT_3ATR/)
  assert.match(src, /MODEL_2B_PURE_MA60/)
})
