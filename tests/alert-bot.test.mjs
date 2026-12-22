import assert from "node:assert/strict"
import test from "node:test"

import {
  computeDivergenceRiskPlan,
  computeMXFRiskPlan,
  computeSSFRiskPlan,
  enrichSSFItemWithRisk,
  getTwTickSize,
  inferSSFContractSpec,
  isActionableSSFBreakout,
} from "../src/risk-sizing.mjs"
import { applyPanamaRolloverAdjustment } from "../src/scan-ssf.mjs"
import {
  buildDivSignalPayload,
  buildDivSummaryPayload,
  buildDivWatchPayload,
  buildMXFSignalPayload,
  buildSSFBreakoutPayload,
  buildSSFCloseSummaryPayload,
} from "../src/formatters.mjs"
import {
  evaluateObv30mNecklineBos,
  evaluateRsi60mImmediate2R,
  mergeBarsWithPanama,
  parseContractMonthFromSymbol,
  resampleTaifexTicksToBars,
  splitClosedBars,
  unpackSeedBars,
} from "../src/scan-divergence.mjs"
import { SEED_BARS_30M, SEED_BARS_60M } from "../src/div-seed-bars.mjs"
import { resolveSSFFromCatalog } from "../discord-bot/worker.mjs"

test("getTwTickSize covers all 6 official TWSE price brackets", () => {
  assert.equal(getTwTickSize(9.5), 0.01)
  assert.equal(getTwTickSize(10), 0.05)
  assert.equal(getTwTickSize(49.95), 0.05)
  assert.equal(getTwTickSize(50), 0.1)
  assert.equal(getTwTickSize(99.9), 0.1)
  assert.equal(getTwTickSize(100), 0.5)
  assert.equal(getTwTickSize(499.5), 0.5)
  assert.equal(getTwTickSize(500), 1)
  assert.equal(getTwTickSize(999), 1)
  assert.equal(getTwTickSize(1000), 5)
  assert.equal(getTwTickSize(2139), 5)
})

test("inferSSFContractSpec handles KindID 4/5/8 and adjusted contracts with unified flags", () => {
  const qff = inferSSFContractSpec({ cid: "QFF", name: "小型台積電期", kindId: "8" })
  assert.equal(qff.shares, 100)
  assert.equal(qff.officialRegistryVerified, true)
  assert.equal(qff.registryVerified, true)
  assert.equal(qff.contractType, "mini_ssf")

  const nyf = inferSSFContractSpec({ cid: "NYF", name: "台灣50 ETF期", kindId: "5" })
  assert.equal(nyf.shares, 10000)
  assert.equal(nyf.officialRegistryVerified, true)
  assert.equal(nyf.registryVerified, true)
  assert.equal(nyf.contractType, "etf_futures")

  const cdf = inferSSFContractSpec({ cid: "CDF", name: "台積電期", kindId: "4" })
  assert.equal(cdf.shares, 2000)
  assert.equal(cdf.officialRegistryVerified, true)
  assert.equal(cdf.registryVerified, true)
  assert.equal(cdf.contractType, "standard_ssf")

  const adj = inferSSFContractSpec({ cid: "OP1", name: "智邦期", kindId: "4" })
  assert.equal(adj.shares, null)
  assert.equal(adj.officialRegistryVerified, false)
  assert.equal(adj.registryVerified, false)
  assert.equal(adj.contractType, "adjusted_unverified")
})

test("computeSSFRiskPlan includes fee/tax/slippage and locks CDF while allowing QFF", () => {
  const cdfPlan = computeSSFRiskPlan({
    entryPrice: 2139,
    stopDist: 30,
    shares: 2000,
    spreadPct: 0.09,
    officialRegistryVerified: true,
    registryVerified: true,
  })
  assert.ok(cdfPlan.roundtripFeeNtd > 0)
  assert.ok(cdfPlan.roundtripTaxNtd > 0)
  assert.ok(cdfPlan.estSlippageNtd > 0)
  assert.ok(cdfPlan.riskPerContractNtd > 60000)
  assert.equal(cdfPlan.maxContracts, 0)
  assert.equal(cdfPlan.riskLocked, true)

  const qffPlan = computeSSFRiskPlan({
    entryPrice: 2139,
    stopDist: 30,
    shares: 100,
    spreadPct: 0.09,
    officialRegistryVerified: true,
    registryVerified: true,
  })
  assert.ok(qffPlan.riskPerContractNtd > 3000)
  assert.ok(qffPlan.maxContracts >= 1)
  assert.equal(qffPlan.riskLocked, false)
  assert.equal(qffPlan.lockReason, null)
})

test("enrichSSFItemWithRisk catches legacy registryVerified=false mismatch", () => {
  const legacy = {
    cid: "OPF",
    name: "智邦期",
    defaultShares: 2000,
    lastPrice: 600,
    spreadPct: 0.1,
    avgVol20: 500,
    registryVerified: false, // missing officialRegistryVerified
    tradePlan: { entryPrice: 600, stopDist: 10 },
    verdict: "LONG_SIGNAL",
  }
  const enriched = enrichSSFItemWithRisk(legacy)
  assert.equal(enriched.officialRegistryVerified, false)
  assert.equal(enriched.registryVerified, false)
  assert.equal(enriched.riskPlan.maxContracts, 0)
  assert.equal(enriched.riskPlan.riskLocked, true)
})

test("isActionableSSFBreakout blocks locked, unverified, wide-spread, and thin-volume breakouts", () => {
  const healthy = enrichSSFItemWithRisk({
    cid: "QFF",
    name: "小型台積電期",
    kindId: "8",
    defaultShares: 100,
    lastPrice: 2139,
    spreadPct: 0.09,
    avgVol20: 5000,
    tradePlan: { entryPrice: 2139, stopDist: 30 },
    verdict: "LONG_SIGNAL",
  })
  assert.equal(isActionableSSFBreakout(healthy), true)

  const locked = enrichSSFItemWithRisk({
    ...healthy,
    cid: "CDF",
    name: "台積電期",
    kindId: "4",
    defaultShares: 2000,
  })
  assert.equal(isActionableSSFBreakout(locked), false)
  assert.equal(isActionableSSFBreakout(locked, { allowLocked: true }), true)

  const unverified = { ...healthy, officialRegistryVerified: false, registryVerified: false }
  assert.equal(isActionableSSFBreakout(unverified), false)

  const wideSpread = { ...healthy, spreadPct: 1.5 }
  assert.equal(isActionableSSFBreakout(wideSpread), false)

  const thinVol = { ...healthy, avgVol20: 50 }
  assert.equal(isActionableSSFBreakout(thinVol), false)

  const watch = { ...healthy, verdict: "COMPRESSED_WATCH" }
  assert.equal(isActionableSSFBreakout(watch), false)
})

test("applyPanamaRolloverAdjustment removes rollover gap while keeping latest bar exact", () => {
  const m = new Map()
  m.set("2026-11-16", new Map([
    ["202611", { date: "2026-11-16", contractDate: "202611", open: 100, high: 102, low: 99, close: 101, volume: 1000 }],
    ["202612", { date: "2026-11-16", contractDate: "202612", open: 115, high: 117, low: 114, close: 116, volume: 200 }],
  ]))
  m.set("2026-11-17", new Map([
    ["202611", { date: "2026-11-17", contractDate: "202611", open: 101, high: 103, low: 100, close: 102, volume: 300 }],
    ["202612", { date: "2026-11-17", contractDate: "202612", open: 116, high: 118, low: 115, close: 117, volume: 1500 }],
  ]))

  const { bars, rolloverCount } = applyPanamaRolloverAdjustment(m)
  assert.equal(rolloverCount, 1)
  assert.equal(bars.length, 2)
  // Latest bar remains at exact live contract price
  assert.equal(bars[1].close, 117)
  assert.equal(bars[1].open, 116)
  // Prior bar shifted by +15 (116 - 101), eliminating the rollover discontinuity
  assert.equal(bars[0].close, 116)
  assert.equal(bars[0].open, 115)
  assert.equal(bars[1].close - bars[0].close, 1)
})

test("computeMXFRiskPlan differentiates TMF, MXF, and TXF risk locks", () => {
  const tmf = computeMXFRiskPlan({ entryPrice: 38757, stopDist: 100, pointValue: 10 })
  const mxf = computeMXFRiskPlan({ entryPrice: 38757, stopDist: 100, pointValue: 50 })
  const txf = computeMXFRiskPlan({ entryPrice: 38757, stopDist: 100, pointValue: 200 })

  assert.equal(tmf.riskLocked, false)
  assert.ok(tmf.maxContracts >= 6)
  assert.equal(mxf.riskLocked, false)
  assert.equal(mxf.maxContracts, 1)
  assert.equal(txf.riskLocked, true)
  assert.equal(txf.maxContracts, 0)
})

test("formatters display risk sizing and separate actionable vs locked breakouts", () => {
  const qff = enrichSSFItemWithRisk({
    cid: "QFF",
    stockId: "2330",
    name: "小型台積電期",
    kindId: "8",
    defaultShares: 100,
    lastPrice: 2139,
    diffRate: 1.2,
    volume: 1000,
    avgVol20: 5000,
    spreadPct: 0.09,
    liquidityWarn: false,
    verdict: "LONG_SIGNAL",
    indicators: { compRatio: 1.8, volRatio: 1.4, ema50: 2000, hh6: 2100, ll6: 2050 },
    tradePlan: { entryPrice: 2139, stopPrice: 2109, stopDist: 30, stopPct: 1.4, beTriggerPrice: 2184, target3RPrice: 2229 },
  })
  const cdf = enrichSSFItemWithRisk({
    ...qff,
    cid: "CDF",
    name: "台積電期",
    kindId: "4",
    defaultShares: 2000,
  })

  const bo = buildSSFBreakoutPayload([cdf], "2026-12-20T13:15:00+08:00", "V4")
  assert.match(bo.discordEmbeds[0].title, /🔒0口鎖定/)
  assert.match(bo.telegramHtml, /鎖定 0 口/)

  const summary = buildSSFCloseSummaryPayload({
    mode: "core",
    scannedAt: "2026-12-20T13:15:00+08:00",
    preset: { name: "V4" },
    counts: { total: 2, customCount: 0, triggeredLong: 2, triggeredShort: 0 },
    items: [qff, cdf],
  })
  assert.equal(summary.discordEmbeds.length, 2) // 1 actionable embed + 1 summary embed
  assert.match(summary.telegramHtml, /可執行起爆 <b>1<\/b> 檔/)
  assert.match(summary.telegramHtml, /風控鎖定\(0口\) <b>1<\/b> 檔/)

  const mxfMsg = buildMXFSignalPayload({
    market: { displayName: "微型臺指期 (TMFA7-F)" },
    preset: { name: "V4" },
    scannedAt: "2026-12-20T10:00:00+08:00",
    liveQuote: { lastPrice: 38757 },
    scan: {
      verdict: "LONG_SIGNAL",
      verdictDetail: "ok",
      latestBar: { label: "12-20 10:00" },
      latestIndicators: { ema50: 38500, compRatio: 1.5, volRatio: 1.3 },
      tradePlan: { entryPrice: 38757, stopPrice: 38657, stopDist: 100, beTriggerPrice: 38907, target3RPrice: 39057, chandelierPrice: 38600, ema13Exit: 38700 },
      riskPlan: computeMXFRiskPlan({ entryPrice: 38757, stopDist: 100, pointValue: 10 }),
    },
  })
  assert.ok(mxfMsg.discordEmbeds[0].fields.some((f) => f.name.includes("風控口數試算")))
  assert.match(mxfMsg.telegramHtml, /單口風險 NT\$/)
})

test("resolveSSFFromCatalog resolves QFF and 小型台積電 instantaneously", () => {
  const byCid = resolveSSFFromCatalog("QFF")
  assert.ok(byCid)
  assert.equal(byCid.cid, "QFF")
  assert.equal(byCid.kindId, "8")

  const byZh = resolveSSFFromCatalog("小型台積電")
  assert.ok(byZh)
  assert.equal(byZh.cid, "QFF")
})

test("computeDivergenceRiskPlan enforces TMF 9.2pt friction, risk budget, notional cap, and 0-lot lock", () => {
  // Single-engine Bal_TMF50 + 60m RSI: NT$1.4M, 0.75% risk = NT$10,500, 40% notional cap = NT$560,000
  // At TX=38,800 (1 TMF = NT$388,000), notional cap binds to 1 contract even when risk allows 4!
  const capBound = computeDivergenceRiskPlan({
    entryPrice: 38800,
    stopDist: 200,
    pointValue: 10,
    capitalNtd: 1_400_000,
    riskPct: 0.0075,
    maxNotionalPct: 0.40,
  })
  assert.equal(capBound.totalFrictionNtd, 92) // 9.2pt * NT$10
  assert.equal(capBound.riskPerContractNtd, 2092)
  assert.equal(capBound.contractsByRisk, 5)
  assert.equal(capBound.contractsByNotional, 1)
  assert.equal(capBound.maxContracts, 1)
  assert.equal(capBound.capBinding, "notional")
  assert.equal(capBound.riskLocked, false)

  // Tight risk / large stop binds by risk budget and locks TXF (NT$200/pt)
  const lockedTxf = computeDivergenceRiskPlan({
    entryPrice: 38800,
    stopDist: 200,
    pointValue: 200,
    capitalNtd: 1_400_000,
    riskPct: 0.0075,
    maxNotionalPct: 0.40,
  })
  assert.equal(lockedTxf.maxContracts, 0)
  assert.equal(lockedTxf.riskLocked, true)
  assert.ok(lockedTxf.lockReason)
})

test("resampleTaifexTicksToBars aligns TAIFEX day (08:45) and night (15:00..05:00) session buckets exactly", () => {
  const dayTicks = [
    ["084600", 39000, 39020, 38990, 39010, 100],
    ["094500", 39010, 39050, 39005, 39040, 200],
    ["094600", 39040, 39060, 39030, 39055, 150],
    ["134500", 38900, 38945, 38890, 38941, 300],
  ]
  const day60 = resampleTaifexTicksToBars(dayTicks, "20261222", false, 60, "202701")
  assert.equal(day60.length, 3)
  assert.equal(day60[0].label, "12-22 08:45")
  assert.equal(day60[0].volume, 300) // 08:46 + 09:45 both inside 08:45..09:44
  assert.equal(day60[1].label, "12-22 09:45")
  assert.equal(day60[2].label, "12-22 12:45")

  // Night session wraps past midnight seamlessly onto next calendar day
  const nightTicks = [
    ["150100", 38905, 38910, 38880, 38890, 120],
    ["000100", 38500, 38520, 38490, 38510, 80],
    ["043100", 38600, 38620, 38590, 38610, 60],
  ]
  const night30 = resampleTaifexTicksToBars(nightTicks, "20261222", true, 30, "202701")
  assert.equal(night30.length, 3)
  assert.equal(night30[0].label, "12-22 15:00")
  assert.equal(night30[1].label, "12-23 00:00")
  assert.equal(night30[2].label, "12-23 04:30")
  assert.equal(parseContractMonthFromSymbol("TMFA7-F", 2026), "202701")
  assert.equal(parseContractMonthFromSymbol("TMFL6-M", 2026), "202612")
})

test("mergeBarsWithPanama adjusts rollover spread backward and splitClosedBars blocks forming bar repaint", () => {
  const stored = [
    { ts: 1000, label: "a", session: "day", contract: "202612", open: 100, high: 105, low: 98, close: 102, volume: 50 },
    { ts: 2000, label: "b", session: "day", contract: "202612", open: 102, high: 106, low: 101, close: 104, volume: 60 },
  ]
  const fresh = [
    { ts: 3000, label: "c", session: "night", contract: "202701", open: 109, high: 112, low: 108, close: 111, volume: 70 },
  ]
  const { bars, rolled, rollSpread } = mergeBarsWithPanama(stored, fresh, { maxBars: 10, rolloverSpreadOverride: 5 })
  assert.equal(rolled, true)
  assert.equal(rollSpread, 5)
  assert.equal(bars[0].close, 107) // shifted +5
  assert.equal(bars[2].close, 111) // latest live price untouched

  const nowMs = Date.UTC(2026, 11, 22, 13, 30, 0) // 21:30 Taipei
  const b1 = { ts: Date.UTC(2026, 11, 22, 12, 0, 0), label: "20:00" } // closed at 21:00
  const b2 = { ts: Date.UTC(2026, 11, 22, 13, 0, 0), label: "21:00" } // forming until 22:00
  const { closed, forming } = splitClosedBars([b1, b2], 60, nowMs)
  assert.equal(closed.length, 1)
  assert.equal(closed[0].label, "20:00")
  assert.equal(forming?.label, "21:00")
})

test("bundled pure-TMF seed bars warm up cleanly and evaluate RSI60 + OBV30 without error", () => {
  const b60 = unpackSeedBars(SEED_BARS_60M)
  const b30 = unpackSeedBars(SEED_BARS_30M)
  assert.ok(b60.length >= 150)
  assert.ok(b30.length >= 250)
  const rsiRes = evaluateRsi60mImmediate2R(b60, { livePrice: b60[b60.length - 1].close })
  const obvRes = evaluateObv30mNecklineBos(b30, { livePrice: b30[b30.length - 1].close })
  assert.notEqual(rsiRes.verdict, "WARMING_UP")
  assert.notEqual(obvRes.verdict, "WARMING_UP")
  assert.ok(Number.isFinite(rsiRes.indicators.rsi14))
  assert.ok(Number.isFinite(obvRes.indicators.atr14))
})

test("evaluateRsi60mImmediate2R detects synthetic bullish RSI divergence and formats Discord/Telegram payload", () => {
  // Construct deterministic 90-bar series with a clear bullish RSI(14) divergence confirmed strictly on the final closed bar (p2 = 86, confirm = 89)
  const bars = []
  let px = 39500
  for (let i = 0; i < 90; i++) {
    if (i < 50) px -= 15
    else if (i <= 65) px -= 45 // deep selloff -> p1 around i=65 (oversold RSI < 30)
    else if (i <= 74) px += 40 // sharp bounce -> RSI recovers
    else if (i <= 86) px -= 35 // new price lower low at i=86 (slower drop -> higher RSI!)
    else px += 45 // 3-bar right confirmation -> confirm at i=89
    bars.push({
      ts: i * 3600 * 1000,
      label: `12-20 ${String(i % 24).padStart(2, "0")}:00`,
      session: "day",
      open: px - 5,
      high: px + 25,
      low: px - 25,
      close: px,
      volume: 10000,
    })
  }
  const res = evaluateRsi60mImmediate2R(bars, {
    livePrice: bars[bars.length - 1].close + 10,
    pointValue: 10,
    capitalNtd: 1_400_000,
    riskPct: 0.0075,
    maxNotionalPct: 0.40,
  })
  assert.equal(res.verdict, "LONG_SIGNAL")
  assert.ok(res.tradePlan.target2RPrice > res.tradePlan.entryPrice)
  assert.ok(res.riskPlan.maxContracts >= 1)

  const fakeData = {
    scannedAt: "2026-12-22T21:30:00+08:00",
    profileName: "Bal_TMF50 + 60m RSI",
    capitalNtd: 1_400_000,
    market: { cid: "TMF", displayName: "微型臺指期 (TMFA7-M)" },
    liveQuote: { lastPrice: res.tradePlan.entryPrice, diffRate: -0.5, activeSession: "夜盤 (盤後)" },
    barsMeta: { closed60m: 90, closed30m: 150 },
    engines: { rsi60: res, obv30: null },
  }
  const sigPayload = buildDivSignalPayload(fakeData, "rsi60")
  assert.match(sigPayload.discordEmbeds[0].title, /60m RSI/)
  assert.ok(sigPayload.discordEmbeds[0].fields.some((f) => f.name.includes("OCO 停利目標 (+2R)")))
  assert.match(sigPayload.telegramHtml, /OCO 停利 \(\+2R\)/)

  const sumPayload = buildDivSummaryPayload(fakeData)
  assert.equal(sumPayload.discordEmbeds.length, 1)
  assert.match(sumPayload.discordEmbeds[0].fields[2].value, /\+2R/)

  // Also test buildDivWatchPayload on armed OBV state
  const watchData = {
    ...fakeData,
    engines: {
      rsi60: null,
      obv30: {
        verdict: "ARMED_BOS_WATCH",
        verdictTitle: "🟡 30m OBV 頸線蓄勢待突破",
        verdictDetail: "ok",
        signalEvent: { p1Bar: { label: "12-22 10:00" }, p1Low: 38800, p2Bar: { label: "12-22 12:30" }, p2Low: 38700 },
        tradePlan: { necklinePrice: 39100, stopPrice: 38700, stopDist: 400, stopPct: 1.02, remainingBars: 28, trailActivate1R: 39500, trailAtrDist: 220 },
        riskPlan: computeDivergenceRiskPlan({ entryPrice: 39100, stopDist: 400, pointValue: 10, capitalNtd: 1_400_000, riskPct: 0.005, maxNotionalPct: 0.35 }),
      },
    },
  }
  const wPayload = buildDivWatchPayload(watchData)
  assert.match(wPayload.discordEmbeds[0].title, /30m OBV 頸線待突破/)
  assert.match(wPayload.telegramHtml, /Stop-Buy 頸線/)
})

