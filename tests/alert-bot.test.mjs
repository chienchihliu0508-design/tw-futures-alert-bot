import assert from "node:assert/strict"
import test from "node:test"

import {
  computeMXFRiskPlan,
  computeSSFRiskPlan,
  enrichSSFItemWithRisk,
  getTwTickSize,
  inferSSFContractSpec,
  isActionableSSFBreakout,
} from "../src/risk-sizing.mjs"
import { applyPanamaRolloverAdjustment } from "../src/scan-ssf.mjs"
import {
  buildMXFSignalPayload,
  buildSSFBreakoutPayload,
  buildSSFCloseSummaryPayload,
} from "../src/formatters.mjs"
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
