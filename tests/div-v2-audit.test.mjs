import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { fileURLToPath } from "node:url"
import { computeDivergenceRiskPlan } from "../src/risk-sizing.mjs"
import { buildDivSummaryPayload } from "../src/formatters.mjs"
import {
  advanceDivergenceStateMachine,
  createEmptyDivergenceState,
  evaluateObv30mNecklineBos,
  evaluateRsi60mImmediate2R,
  findCausalLowPivots,
  mergeBarsWithPanama,
  packBarsForStorage,
  runDivergenceScan,
  unpackSeedBars,
} from "../src/scan-divergence.mjs"

test("P0 rounding boundary (1,398,399 / 22,000 / 690pt): conservative floor/ceil yields 0 contracts matching Python", () => {
  const rp = computeDivergenceRiskPlan({
    entryPrice: 22000,
    stopDist: 690,
    pointValue: 10,
    capitalNtd: 1398399,
    riskPct: 0.005,
    maxNotionalPct: 0.35,
    rtPts: 9.2,
  })
  // Budget = floor(1398399 * 0.005) = 6991 < riskPerContract = ceil(699.2 * 10) = 6992 -> 0 lots!
  assert.equal(rp.riskBudgetNtd, 6991)
  assert.equal(rp.riskPerContractNtd, 6992)
  assert.equal(rp.maxContracts, 0)
  assert.equal(rp.riskLocked, true)
})

test("P0 hard 5-lot cap is un-bypassable even when maxContractsCap=8 and strict <35% ceiling blocks exact 35.0%", () => {
  const rpCap = computeDivergenceRiskPlan({
    entryPrice: 10000,
    stopDist: 50,
    pointValue: 10,
    capitalNtd: 5000000,
    riskPct: 0.005,
    maxNotionalPct: 0.35,
    rtPts: 9.2,
    maxContractsCap: 8,
  })
  assert.equal(rpCap.maxContracts, 5)
  assert.equal(rpCap.maxContractsCap, 5)

  // Exact 35.0% boundary: cap=1,400,000 => 35% = 490,000. Used=455,000 + 1*35,000 == 490,000 -> MUST lock to 0 (strict <35%)!
  const rpExact35 = computeDivergenceRiskPlan({
    entryPrice: 20000,
    stopDist: 80,
    pointValue: 10,
    capitalNtd: 1400000,
    riskPct: 0.005,
    maxNotionalPct: 0.35,
    staticMarginPerContractNtd: 35000,
    usedAccountMarginNtd: 455000,
    maxAccountMarginPct: 0.35,
  })
  assert.equal(rpExact35.maxContracts, 0)
  assert.equal(rpExact35.riskLocked, true)

  // Just below 35.0%: Used=454,999 + 1*35,000 = 489,999 < 490,000 -> allows 1 contract
  const rpBelow35 = computeDivergenceRiskPlan({
    entryPrice: 20000,
    stopDist: 80,
    pointValue: 10,
    capitalNtd: 1400000,
    riskPct: 0.005,
    maxNotionalPct: 0.35,
    staticMarginPerContractNtd: 35000,
    usedAccountMarginNtd: 454999,
    maxAccountMarginPct: 0.35,
  })
  assert.equal(rpBelow35.maxContracts, 1)

  // Synchronized 3-sleeve cap: 1.4M * 35% = 490,000; used 455,000, rem 35,000 < 35,050 -> 0 lots!
  const rp3 = computeDivergenceRiskPlan({
    entryPrice: 38000,
    stopDist: 80,
    pointValue: 10,
    capitalNtd: 1400000,
    riskPct: 0.005,
    maxNotionalPct: 0.35,
    staticMarginPerContractNtd: 35050,
    usedAccountMarginNtd: 455000,
    maxAccountMarginPct: 0.35,
  })
  assert.equal(rp3.maxContracts, 0)
  assert.equal(rp3.riskLocked, true)

  // Fail-closed on NaN / Infinity inputs
  const rpNan = computeDivergenceRiskPlan({
    entryPrice: 22000,
    stopDist: 100,
    capitalNtd: NaN,
    usedAccountMarginNtd: 0,
  })
  assert.equal(rpNan.maxContracts, 0)
  assert.equal(rpNan.riskLocked, true)

  const rpNanUsed = computeDivergenceRiskPlan({
    entryPrice: 22000,
    stopDist: 100,
    capitalNtd: 1400000,
    usedAccountMarginNtd: NaN,
  })
  assert.equal(rpNanUsed.maxContracts, 0)
  assert.equal(rpNanUsed.riskLocked, true)
})

test("P0 causal equal-low pivots: strict prefix invariance under truncation (0 disappearing pivots!)", () => {
  const lows = [105, 104, 103, 102, 101, 100, 102, 100, 103, 104, 105, 106, 102, 101, 100, 100, 101, 102, 103, 104]
  const fullPivots = findCausalLowPivots(lows, 5, 3)
  for (let t = 9; t < lows.length; t++) {
    const subPivots = findCausalLowPivots(lows.slice(0, t + 1), 5, 3)
    const expectedPrefix = fullPivots.filter((p) => p + 3 <= t)
    assert.deepEqual(subPivots, expectedPrefix, `Disappearing/rewritten pivot at truncation t=${t}`)
  }
})

test("P0 intra-batch Panama rollover preserves raw contracts [A, A, B] without double-adjusting on repeated merge", () => {
  const stored = [{ ts: 1000, open: 10000, high: 10005, low: 9995, close: 10000, volume: 100, session: "d", contract: "202612" }]
  const fresh = [
    { ts: 2000, open: 10005, high: 10015, low: 10000, close: 10010, volume: 120, session: "d", contract: "202612" },
    { ts: 3000, open: 10110, high: 10120, low: 10105, close: 10115, volume: 150, session: "d", contract: "202701" },
  ]
  const res = mergeBarsWithPanama(stored, fresh, { maxBars: 10 })
  assert.equal(res.rolled, true)
  assert.equal(res.rollSpread, 100)
  assert.equal(res.bars[0].close, 10100)
  assert.equal(res.bars[1].close, 10110)
  assert.equal(res.bars[2].close, 10115)
  // Original raw contract audit trail MUST stay A, A, B (NOT overwritten to B, B, B!)
  assert.deepEqual(
    res.bars.map((b) => b.contract),
    ["202612", "202612", "202701"]
  )
  assert.deepEqual(
    res.bars.map((b) => b.panamaBasisContract),
    ["202701", "202701", "202701"]
  )

  // Pack & unpack preserves BOTH raw contract AND panamaBasisContract -> repeated merge does NOT double-adjust!
  const packed = packBarsForStorage(res.bars, 10)
  assert.equal(packed[0][7], "202612")
  assert.equal(packed[0][8], "202701")
  const unpacked = unpackSeedBars(packed, "FALLBACK")
  assert.deepEqual(unpacked.map((b) => b.contract), ["202612", "202612", "202701"])
  const res2 = mergeBarsWithPanama(unpacked, [{ ts: 4000, open: 10115, high: 10125, low: 10110, close: 10120, volume: 100, session: "d", contract: "202701" }], { maxBars: 10 })
  assert.equal(res2.rolled, false)
  assert.equal(res2.rollSpread, 0)
  assert.equal(res2.bars[0].close, 10100)
})

test("P0 persistent KV state machine is idempotent on duplicate replays", () => {
  const st0 = createEmptyDivergenceState(1400000)
  const bars = []
  for (let i = 0; i < 80; i++) {
    bars.push({
      ts: 1700000000000 + i * 3600000,
      label: `bar_${i}`,
      session: "day",
      contract: "202612",
      open: 20000 + (i % 5),
      high: 20020 + (i % 5),
      low: 19980 + (i % 5),
      close: 20005 + (i % 5),
      volume: 1000,
    })
  }
  const r1 = advanceDivergenceStateMachine(st0, bars, bars)
  const r2 = advanceDivergenceStateMachine(r1.state, bars, bars)
  assert.deepEqual(r1.state, r2.state)
  assert.equal(r2.actions.length, 0)
})

test("P0 Round-2 counterexample: batch vs incremental state machine produces IDENTICAL fills when OBV triggers in 1st 30m half while RSI exits in 2nd 30m half", () => {
  const t0 = 1700000000000
  const bars60 = []
  const bars30 = []
  for (let i = 0; i < 77; i++) {
    const ts60 = t0 + i * 3600_000
    bars60.push({
      ts: ts60, label: `h_${i}`, session: "day", contract: "202612",
      open: 22000, high: 22050, low: 21950, close: 22000, volume: 1000,
    })
    bars30.push({
      ts: ts60, label: `m_${i}_a`, session: "day", contract: "202612",
      open: 22000, high: 22040, low: 21960, close: 22000, volume: 500,
    })
    bars30.push({
      ts: ts60 + 1800_000, label: `m_${i}_b`, session: "day", contract: "202612",
      open: 22000, high: 22050, low: 21950, close: 22000, volume: 500,
    })
  }

  // On bar 77 (hour [t0+77h, t0+78h]):
  // - RSI60 is ALREADY holding 3 lots (3 * 35,050 = 105,150) + CORE uses 360,000 => 465,150 used (<490,000; rem = 24,850 < 35,050).
  // - OBV30 is ALREADY armed with trigPx=22030, slPx=21900, contracts=2.
  // - First 30m bar [77:00..77:30]: high=22040 triggers OBV30 breakout! At 77:30, RSI60 has NOT closed yet, so RSI60 margin is STILL locked -> OBV MUST be blocked (0 lots)!
  // - Second 30m bar [77:30..78:00]: drops to low=21800 -> RSI60 hits SL at 78:00 close!
  const ts77 = t0 + 77 * 3600_000
  const b60_77 = { ts: ts77, label: "h_77", session: "day", contract: "202612", open: 22000, high: 22040, low: 21800, close: 21850, volume: 2000 }
  const b30_77a = { ts: ts77, label: "m_77_a", session: "day", contract: "202612", open: 22000, high: 22040, low: 21980, close: 22035, volume: 1000 }
  const b30_77b = { ts: ts77 + 1800_000, label: "m_77_b", session: "day", contract: "202612", open: 22035, high: 22035, low: 21800, close: 21850, volume: 1000 }

  const seedState = createEmptyDivergenceState(1400000)
  seedState.rsi60.lastProcessedTs = bars60[bars60.length - 1].ts
  seedState.obv30.lastProcessedTs = bars30[bars30.length - 1].ts
  seedState.rsi60.pos = { signalId: "rsi_open", entryTs: bars60[75].ts, entryPx: 22000, slPx: 21900, tpPx: 22200, contracts: 3, barsHeld: 2 }
  seedState.obv30.armed = { signalId: "obv_arm", trigPx: 22030, slPx: 21900, contracts: 2, barsWaited: 1 }

  const opts = { staticMarginPerContractNtd: 35050, coreUsedMarginNtd: 360000, maxAccountMarginPct: 0.35 }

  // 1) Batch replay (receives both 30m bars and the 60m bar in one call)
  const batchRes = advanceDivergenceStateMachine(
    seedState,
    [...bars60, b60_77],
    [...bars30, b30_77a, b30_77b],
    opts
  )

  // 2) Incremental replay (first receives b30_77a at 77:30, then b30_77b + b60_77 at 78:00)
  const inc1 = advanceDivergenceStateMachine(seedState, bars60, [...bars30, b30_77a], opts)
  const inc2 = advanceDivergenceStateMachine(inc1.state, [...bars60, b60_77], [...bars30, b30_77a, b30_77b], opts)

  // BOTH must block OBV30 at 77:30 (0 OBV entries!) and match identically!
  assert.equal(batchRes.state.fills.filter((f) => f.engine === "obv30").length, 0)
  assert.equal(inc2.state.fills.filter((f) => f.engine === "obv30").length, 0)
  assert.deepEqual(batchRes.state, inc2.state)
})

test("P0 Round-2 counterexample: runDivergenceScan forwards usedAccountMarginNtd & state machine -> LOCKED_ZERO_LOT (0 lots, NEVER 2 lots!)", async () => {
  // Build deterministic 60m bullish RSI divergence series ending on the latest bar (exact analog of 2024-12-20 23:00!)
  const t0 = 1734000000000
  const bars60 = []
  const bars30 = []
  for (let i = 0; i < 85; i++) {
    let close = 23000 - i * 8
    let low = close - 15
    let high = close + 15
    if (i >= 55 && i <= 62) {
      // Deep drop -> P1 at i=60 (very low RSI)
      close = 22500 - (i - 54) * 55
      low = i === 60 ? 22050 : close - 10
      high = close + 20
    } else if (i >= 63 && i <= 75) {
      // Bounce to recover RSI
      close = 22120 + (i - 62) * 35
      low = close - 10
      high = close + 20
    } else if (i >= 76 && i <= 81) {
      // Second dip to lower low P2 at i=81 (confirm at i=84!), milder RSI decline
      const step = i - 75
      close = 22550 - step * 82
      low = i === 81 ? 22010 : close - 10
      high = close + 20
    } else if (i >= 82) {
      // 3 confirmation bars strictly above P2 low (22010)
      close = 22180 + (i - 81) * 40
      low = 22080 + (i - 81) * 20
      high = close + 20
    }
    const ts60 = t0 + i * 3600_000
    bars60.push({
      ts: ts60, label: `2024-12-20_h${i}`, session: "night", contract: "202501",
      open: close - 5, high, low, close, volume: 1200,
    })
    bars30.push({
      ts: ts60, label: `2024-12-20_m${i}a`, session: "night", contract: "202501",
      open: close - 5, high, low, close, volume: 600,
    })
    bars30.push({
      ts: ts60 + 1800_000, label: `2024-12-20_m${i}b`, session: "night", contract: "202501",
      open: close - 5, high, low, close, volume: 600,
    })
  }
  const nowMs = bars60[bars60.length - 1].ts + 70 * 60_000
  const preloadedBars = {
    market: { id: "tmf", cid: "TMF", symbol: "TMFA5", displayName: "微型台指", pointValue: 10, rtPts: 9.2, contractMonth: "202501" },
    liveQuote: { lastPrice: bars60[bars60.length - 1].close, refPrice: 22200, diff: 0, diffRate: 0, activeSession: "夜盤", quoteDate: "20241220", quoteTime: "235900" },
    bars60m: bars60,
    bars30m: bars30,
    rollover: { rolled60m: false, rollSpread60m: 0, rolled30m: false, rollSpread30m: 0 },
    nextStoredState: { contract: "202501", updatedAt: "2024-12-20T23:59:00+08:00", bars60m: [], bars30m: [] },
  }

  // First confirm baseline with 0 used margin produces LONG_SIGNAL (>=1 lot)
  const directFree = evaluateRsi60mImmediate2R(bars60, {
    livePrice: preloadedBars.liveQuote.lastPrice, pointValue: 10, rtPts: 9.2,
    capitalNtd: 1400000, riskPct: 0.005, maxNotionalPct: 0.35,
    staticMarginPerContractNtd: 35050, usedAccountMarginNtd: 0, maxAccountMarginPct: 0.35,
  })
  assert.equal(directFree.verdict, "LONG_SIGNAL")
  assert.ok(directFree.riskPlan.maxContracts >= 1)

  // Now call runDivergenceScan with usedAccountMarginNtd = 455,000 (rem 35,000 < 35,050)
  const scanLocked = await runDivergenceScan({
    market: "tmf",
    engines: "rsi60,obv30",
    capitalNtd: 1400000,
    staticMarginPerContractNtd: 35050,
    usedAccountMarginNtd: 455000,
    maxAccountMarginPct: 0.35,
    nowMs,
    preloadedBars,
  })
  assert.equal(scanLocked.engines.rsi60.verdict, "LOCKED_ZERO_LOT")
  assert.equal(scanLocked.engines.rsi60.riskPlan.maxContracts, 0)
  assert.equal(scanLocked.engines.rsi60.riskPlan.riskLocked, true)
  // Verify state machine was executed and persisted inside nextStoredState.divState!
  assert.ok(scanLocked.nextStoredState.divState)
  assert.equal(scanLocked.nextStoredState.divState.rsi60.lastProcessedTs, bars60[bars60.length - 1].ts)
  assert.equal(scanLocked.nextStoredState.divState.rsi60.pending, null)
})

import {
  buildDivQueryResponse,
  decideDivCronAlerts,
  loadCoreRiskState,
} from "../discord-bot/worker.mjs"

test("P0 Round-3 counterexample: NaN/Inf maxContractsCap & precommittedContracts fail-closed to 0 (NEVER 5 lots!)", () => {
  for (const badCap of [NaN, Infinity, -1, 0, "", true]) {
    const rp = computeDivergenceRiskPlan({
      entryPrice: 22000, stopDist: 80, capitalNtd: 1400000, maxContractsCap: badCap,
    })
    assert.equal(rp.maxContracts, 0, `maxContractsCap=${String(badCap)} must lock 0`)
    assert.equal(rp.riskLocked, true)
  }
  for (const badPre of [NaN, Infinity, -1, "", false]) {
    const rp = computeDivergenceRiskPlan({
      entryPrice: 22000, stopDist: 80, capitalNtd: 1400000, precommittedContracts: badPre,
    })
    assert.equal(rp.maxContracts, 0, `precommittedContracts=${String(badPre)} must lock 0`)
    assert.equal(rp.riskLocked, true)
  }
})

test("P0 Round-3 counterexample: real worker.mjs loadCoreRiskState fails CLOSED on missing/corrupt/stale/throwing KV", async () => {
  const nowMs = Date.parse("2026-12-27T10:00:00+08:00")
  const envMissing = { ALERT_STATE: { get: async () => null } }
  assert.equal((await loadCoreRiskState(envMissing, nowMs)).riskStateValid, false)

  const envThrow = { ALERT_STATE: { get: async () => { throw new Error("KV timeout") } } }
  assert.equal((await loadCoreRiskState(envThrow, nowMs)).riskStateValid, false)

  const envNaN = { ALERT_STATE: { get: async () => ({ coreUsedMarginNtd: "NaN", updatedAt: "2026-12-27T09:00:00+08:00" }) } }
  assert.equal((await loadCoreRiskState(envNaN, nowMs)).riskStateValid, false)

  const envStale = { ALERT_STATE: { get: async () => ({ coreUsedMarginNtd: 100000, updatedAt: "2026-12-24T00:00:00+08:00" }) } }
  assert.equal((await loadCoreRiskState(envStale, nowMs)).riskStateValid, false)

  const envFresh = { ALERT_STATE: { get: async () => ({ coreUsedMarginNtd: 210000, staticMarginPerContractNtd: 35050, updatedAt: "2026-12-27T09:30:00+08:00" }) } }
  const rFresh = await loadCoreRiskState(envFresh, nowMs)
  assert.equal(rFresh.riskStateValid, true)
  assert.equal(rFresh.coreUsedMarginNtd, 210000)
})

test("P0 Round-3 counterexample: already-holding RSI leg & CORE=419k+same-leg=2 NEVER emit LONG_SIGNAL or cron dispatch", async () => {
  const t0 = 1734000000000
  const bars60 = []
  const bars30 = []
  for (let i = 0; i < 85; i++) {
    let close = 23000 - i * 8
    let low = close - 15
    let high = close + 15
    if (i >= 55 && i <= 62) { close = 22500 - (i - 54) * 55; low = i === 60 ? 22050 : close - 10; high = close + 20 }
    else if (i >= 63 && i <= 75) { close = 22120 + (i - 62) * 35; low = close - 10; high = close + 20 }
    else if (i >= 76 && i <= 81) { close = 22550 - (i - 75) * 82; low = i === 81 ? 22010 : close - 10; high = close + 20 }
    else if (i >= 82) { close = 22180 + (i - 81) * 40; low = 22080 + (i - 81) * 20; high = close + 20 }
    const ts60 = t0 + i * 3600_000
    bars60.push({ ts: ts60, label: `h${i}`, session: "night", contract: "202501", open: close - 5, high, low, close, volume: 1200 })
    bars30.push({ ts: ts60, label: `m${i}a`, session: "night", contract: "202501", open: close - 5, high, low, close, volume: 600 })
    bars30.push({ ts: ts60 + 1800_000, label: `m${i}b`, session: "night", contract: "202501", open: close - 5, high, low, close, volume: 600 })
  }
  const nowMs = bars60[bars60.length - 1].ts + 70 * 60_000
  const preloadedBars = {
    market: { id: "tmf", cid: "TMF", symbol: "TMFA5", displayName: "微型台指", pointValue: 10, rtPts: 9.2, contractMonth: "202501" },
    liveQuote: { lastPrice: bars60[bars60.length - 1].close, refPrice: 22200, diff: 0, diffRate: 0, activeSession: "夜盤", quoteDate: "20241220", quoteTime: "235900" },
    bars60m: bars60, bars30m: bars30,
    rollover: { rolled60m: false, rollSpread60m: 0, rolled30m: false, rollSpread30m: 0 },
    nextStoredState: { contract: "202501", updatedAt: "2024-12-20T23:59:00+08:00", bars60m: [], bars30m: [] },
  }

  const divStateHeld1 = createEmptyDivergenceState(1400000)
  divStateHeld1.rsi60.lastProcessedTs = bars60[bars60.length - 2].ts
  divStateHeld1.obv30.lastProcessedTs = bars30[bars30.length - 1].ts
  divStateHeld1.rsi60.pos = { signalId: "prev_rsi", entryTs: bars60[70].ts, entryPx: 22100, slPx: 21500, tpPx: 23500, contracts: 1, barsHeld: 10, basisContract: "202501" }
  const resHeld1 = await runDivergenceScan({
    market: "tmf", engines: "rsi60,obv30", capitalNtd: 1400000, coreUsedMarginNtd: 0,
    storedState: { divState: divStateHeld1 }, preloadedBars, nowMs,
  })
  assert.equal(resHeld1.engines.rsi60.verdict, "HOLDING_POSITION")
  assert.equal(resHeld1.engines.rsi60.riskPlan.maxContracts, 0)
  assert.equal(decideDivCronAlerts(resHeld1, { mktKey: "TMF", session: "day" }).dispatches.length, 0)

  const divStateHeld2 = createEmptyDivergenceState(1400000)
  divStateHeld2.rsi60.lastProcessedTs = bars60[bars60.length - 2].ts
  divStateHeld2.obv30.lastProcessedTs = bars30[bars30.length - 1].ts
  divStateHeld2.rsi60.pos = { signalId: "prev_rsi2", entryTs: bars60[70].ts, entryPx: 22100, slPx: 21500, tpPx: 23500, contracts: 2, barsHeld: 10, basisContract: "202501" }
  const resHeld2 = await runDivergenceScan({
    market: "tmf", engines: "rsi60,obv30", capitalNtd: 1400000, coreUsedMarginNtd: 419000,
    staticMarginPerContractNtd: 35050, maxAccountMarginPct: 0.35,
    storedState: { divState: divStateHeld2 }, preloadedBars, nowMs,
  })
  assert.equal(resHeld2.engines.rsi60.riskPlan.maxContracts, 0)
  assert.equal(decideDivCronAlerts(resHeld2, { mktKey: "TMF", session: "day" }).dispatches.length, 0)

  const resNan = await runDivergenceScan({
    market: "tmf", engines: "rsi60,obv30", capitalNtd: 1400000, coreUsedMarginNtd: NaN,
    preloadedBars, nowMs,
  })
  assert.equal(resNan.riskControls.riskStateValid, false)
  assert.equal(resNan.engines.rsi60.verdict, "RISK_LOCKED")
  assert.equal(resNan.engines.rsi60.riskPlan.maxContracts, 0)
  assert.equal(decideDivCronAlerts(resNan, { mktKey: "TMF", session: "day" }).dispatches.length, 0)

  const qRes = await buildDivQueryResponse("tmf", "rsi60,obv30", { ALERT_STATE: { get: async () => null, put: async () => {} } }, { nowMs, preloadedBars })
  assert.equal(qRes.divData.riskControls.riskStateValid, false)
  assert.equal(qRes.divData.engines.rsi60.riskPlan.maxContracts, 0)
})

test("P0 Round-3 counterexample: overlapping raw [A, B] Panama replay stays [10100, 10110, 10115] & open position shifts TP/SL across +100 roll without fake TP2R_GAP", () => {
  const stored = [{ ts: 1000, open: 10000, high: 10005, low: 9995, close: 10000, volume: 100, session: "d", contract: "202612" }]
  const rawAB = [
    { ts: 2000, open: 10005, high: 10015, low: 10000, close: 10010, volume: 120, session: "d", contract: "202612" },
    { ts: 3000, open: 10110, high: 10120, low: 10105, close: 10115, volume: 150, session: "d", contract: "202701" },
  ]
  const m1 = mergeBarsWithPanama(stored, rawAB, { maxBars: 10 })
  assert.deepEqual(m1.bars.map((b) => b.close), [10100, 10110, 10115])
  const m2 = mergeBarsWithPanama(m1.bars, rawAB, { maxBars: 10 })
  assert.deepEqual(m2.bars.map((b) => b.close), [10100, 10110, 10115])
  assert.equal(m2.rolled, false)

  const t0 = 1700000000000
  const barsA = []
  for (let i = 0; i < 77; i++) {
    barsA.push({ ts: t0 + i * 3600_000, label: `b${i}`, session: "day", contract: "202612", open: 10000, high: 10005, low: 9995, close: 10000, volume: 500 })
  }
  const barRollB = { ts: t0 + 77 * 3600_000, label: "b77_roll", session: "day", contract: "202701", open: 10100, high: 10105, low: 10095, close: 10100, volume: 500 }
  const merged = mergeBarsWithPanama(barsA, [barRollB], { maxBars: 220 })
  assert.equal(merged.rolled, true)
  assert.equal(merged.rollSpread, 100)

  const stOpen = createEmptyDivergenceState(1400000)
  stOpen.rsi60.lastProcessedTs = barsA[barsA.length - 1].ts
  stOpen.rsi60.pos = { signalId: "roll_test", entryTs: barsA[75].ts, entryPx: 10000, slPx: 9950, tpPx: 10100, contracts: 1, barsHeld: 1, basisContract: "202612" }
  const smAfter = advanceDivergenceStateMachine(stOpen, merged.bars, [], { coreUsedMarginNtd: 0 })
  assert.equal(smAfter.state.fills.length, 0)
  assert.ok(smAfter.state.rsi60.pos)
  assert.equal(smAfter.state.rsi60.pos.tpPx, 10200)
  assert.equal(smAfter.state.rsi60.pos.entryPx, 10100)
})

import { SEED_BARS_60M, SEED_BARS_30M } from "../src/div-seed-bars.mjs"

test("P0 Round-4 v5: live-quote adverse move strictly downscales contracts to min(precommitted, liveMax) & recalculates totals", async () => {
  const t0 = 1734000000000
  const bars60 = []
  const bars30 = []
  for (let i = 0; i < 85; i++) {
    let close = 23000 - i * 8
    let low = close - 15
    let high = close + 15
    if (i >= 55 && i <= 62) { close = 22500 - (i - 54) * 55; low = i === 60 ? 22050 : close - 10; high = close + 20 }
    else if (i >= 63 && i <= 75) { close = 22120 + (i - 62) * 35; low = close - 10; high = close + 20 }
    else if (i >= 76 && i <= 81) { close = 22550 - (i - 75) * 82; low = i === 81 ? 22010 : close - 10; high = close + 20 }
    else if (i >= 82) { close = 22180 + (i - 81) * 40; low = 22080 + (i - 81) * 20; high = close + 20 }
    const ts60 = t0 + i * 3600_000
    bars60.push({ ts: ts60, label: `h${i}`, session: "night", contract: "202501", open: close - 5, high, low, close, volume: 1200 })
    bars30.push({ ts: ts60, label: `m${i}a`, session: "night", contract: "202501", open: close - 5, high, low, close, volume: 600 })
    bars30.push({ ts: ts60 + 1800_000, label: `m${i}b`, session: "night", contract: "202501", open: close - 5, high, low, close, volume: 600 })
  }
  const nowMs = bars60[bars60.length - 1].ts + 70 * 60_000
  // Bar close is 22300 (stop 22010 -> dist 290 -> risk 2992 -> bar-close precommit = 2 lots!)
  // Now live quote jumps up to 22370 (stop 22010 -> dist 360 -> risk 3692 -> live budget 7000 only allows 1 lot!)
  const preloadedMoved = {
    market: { id: "tmf", cid: "TMF", symbol: "TMFA5", displayName: "微型台指", pointValue: 10, rtPts: 9.2, contractMonth: "202501" },
    liveQuote: { lastPrice: 22370, refPrice: 22300, diff: 70, diffRate: 0.31, activeSession: "夜盤", quoteDate: "20241221", quoteTime: "002216" },
    bars60m: bars60, bars30m: bars30,
    rollover: { rolled60m: false, rollSpread60m: 0, rolled30m: false, rollSpread30m: 0 },
    nextStoredState: { contract: "202501", updatedAt: "2024-12-21T00:22:16+08:00", bars60m: [], bars30m: [] },
  }
  const scanMoved = await runDivergenceScan({
    market: "tmf", engines: "rsi60,obv30", capitalNtd: 1400000, coreUsedMarginNtd: 0,
    preloadedBars: preloadedMoved, nowMs,
  })
  assert.equal(scanMoved.engines.rsi60.riskPlan.maxContracts, 1)
  assert.equal(scanMoved.approvedAlerts.rsi60.contracts, 1)
  assert.equal(scanMoved.engines.rsi60.riskPlan.estTotalRiskNtd, scanMoved.engines.rsi60.riskPlan.riskPerContractNtd)
  assert.ok(scanMoved.engines.rsi60.riskPlan.estTotalRiskNtd <= 7000)
  assert.ok(!scanMoved.engines.rsi60.verdictDetail.includes("可下 2 口"), "verdictDetail must sync downscaled contracts")
  const cronPlan = decideDivCronAlerts(scanMoved, { mktKey: "TMF", session: "night" })
  assert.equal(cronPlan.dispatches.length, 1)
  assert.equal(cronPlan.dispatches[0].contracts, 1)

  // Also check invalid riskState locks BOTH verdictTitle & verdictDetail (never shows 觸發做多)
  const scanLocked = await runDivergenceScan({
    market: "tmf", engines: "rsi60,obv30", capitalNtd: 1400000, coreUsedMarginNtd: 0,
    riskStateInvalid: true, riskLockReason: "KV 逾時鎖定測試",
    preloadedBars: preloadedMoved, nowMs,
  })
  assert.equal(scanLocked.engines.rsi60.verdict, "RISK_LOCKED")
  assert.ok(!scanLocked.engines.rsi60.verdictTitle.includes("觸發做多"))
  assert.ok(!scanLocked.engines.rsi60.verdictDetail.includes("可下"))
})

test("P0 Round-4 v5: explicit precommittedContracts=null, [0] array, stale KV + CORE_USED_MARGIN_NTD=0, & corrupt pending.contracts=NaN ALL fail CLOSED", async () => {
  // 1. Explicit null precommittedContracts -> 0 lots
  const rpNull = computeDivergenceRiskPlan({
    entryPrice: 22000, stopDist: 80, capitalNtd: 1400000, precommittedContracts: null,
  })
  assert.equal(rpNull.maxContracts, 0)
  assert.equal(rpNull.riskLocked, true)

  // 2. [0] array coerced as coreUsedMarginNtd in KV -> FAIL CLOSED
  const nowMs = Date.parse("2026-12-27T10:00:00+08:00")
  const envArr = { ALERT_STATE: { get: async () => ({ coreUsedMarginNtd: [0], updatedAt: "2026-12-27T09:30:00+08:00" }) } }
  assert.equal((await loadCoreRiskState(envArr, nowMs)).riskStateValid, false)

  // 3. Stale/missing/throwing KV WITH CORE_USED_MARGIN_NTD=0 MUST NOT bypass KV!
  for (const envBad of [
    { CORE_USED_MARGIN_NTD: "0", ALERT_STATE: { get: async () => null } },
    { CORE_USED_MARGIN_NTD: "0", ALERT_STATE: { get: async () => ({ coreUsedMarginNtd: 0, updatedAt: "2026-12-20T00:00:00+08:00" }) } },
    { CORE_USED_MARGIN_NTD: "0", ALERT_STATE: { get: async () => { throw new Error("KV down") } } },
    { CORE_USED_MARGIN_NTD: "0" }, // no KV and no CORE_USED_MARGIN_UPDATED_AT timestamp!
  ]) {
    assert.equal((await loadCoreRiskState(envBad, nowMs)).riskStateValid, false)
  }

  // 4. Corrupt pending.contracts = NaN preserved across clone -> blocked (0 entries!)
  const t0 = 1734000000000
  const bars60 = []
  for (let i = 0; i < 86; i++) {
    bars60.push({ ts: t0 + i * 3600_000, label: `b${i}`, session: "day", contract: "202501", open: 22100, high: 22150, low: 22050, close: 22120, volume: 500 })
  }
  const stCorrupt = createEmptyDivergenceState(1400000)
  stCorrupt.rsi60.lastProcessedTs = bars60[84].ts
  stCorrupt.rsi60.pending = { signalId: "corrupt_1", slPx: 22000, atrRef: 100, contracts: NaN, basisContract: "202501" }
  const smOut = advanceDivergenceStateMachine(stCorrupt, bars60, [], { coreUsedMarginNtd: 0 })
  assert.equal(smOut.state.rsi60.pos, null)
  assert.equal(smOut.actions.filter((a) => a.type === "ENTRY").length, 0)
})

test("P0 Round-4 v5: resting OBV 2 lots cancelled when CORE rises to 455k (<35% cap) & seed bars contain 2026-12-12 00:00..04:59", async () => {
  const t0 = 1734000000000
  const bars60 = []
  const bars30 = []
  for (let i = 0; i < 85; i++) {
    const ts = t0 + i * 3600_000
    bars60.push({ ts, label: `h${i}`, session: "day", contract: "202501", open: 22100, high: 22120, low: 22080, close: 22100, volume: 500 })
    bars30.push({ ts, label: `m${i}a`, session: "day", contract: "202501", open: 22100, high: 22120, low: 22080, close: 22100, volume: 250 })
    bars30.push({ ts: ts + 1800_000, label: `m${i}b`, session: "day", contract: "202501", open: 22100, high: 22120, low: 22080, close: 22100, volume: 250 })
  }
  const stWithObv = createEmptyDivergenceState(1400000)
  stWithObv.rsi60.lastProcessedTs = bars60[84].ts
  stWithObv.obv30.lastProcessedTs = bars30[bars30.length - 1].ts
  stWithObv.obv30.armed = { signalId: "obv_rest_1", trigPx: 22300, slPx: 22000, contracts: 2, barsWaited: 3, basisContract: "202501" }

  const smTrim = advanceDivergenceStateMachine(stWithObv, bars60, bars30, {
    coreUsedMarginNtd: 455000,
    staticMarginPerContractNtd: 35050,
    maxAccountMarginPct: 0.35,
    liveRefPrice: 22100,
  })
  assert.equal(smTrim.state.obv30.armed, null)
  assert.ok(smTrim.actions.some((a) => a.type === "RESTING_ORDER_CANCELLED_MARGIN" && a.engine === "obv30"))

  // Verify cold-start seed bars include 2026-12-12 00:00..04:59 (5x60m & 10x30m)
  const dec12Start = Date.parse("2026-12-12T00:00:00+08:00")
  const dec12End = Date.parse("2026-12-12T05:00:00+08:00")
  const n60 = SEED_BARS_60M.filter((b) => b[0] >= dec12Start && b[0] < dec12End).length
  const n30 = SEED_BARS_30M.filter((b) => b[0] >= dec12Start && b[0] < dec12End).length
  assert.equal(n60, 5)
  assert.equal(n30, 10)
})

function buildRound5RsiFixture() {
  const t0 = 1734000000000
  const bars60 = []
  const bars30 = []
  for (let i = 0; i < 85; i++) {
    let close = 23000 - i * 8
    let low = close - 15
    let high = close + 15
    if (i >= 55 && i <= 62) { close = 22500 - (i - 54) * 55; low = i === 60 ? 22050 : close - 10; high = close + 20 }
    else if (i >= 63 && i <= 75) { close = 22120 + (i - 62) * 35; low = close - 10; high = close + 20 }
    else if (i >= 76 && i <= 81) { close = 22550 - (i - 75) * 82; low = i === 81 ? 22010 : close - 10; high = close + 20 }
    else if (i >= 82) { close = 22180 + (i - 81) * 40; low = 22080 + (i - 81) * 20; high = close + 20 }
    const ts60 = t0 + i * 3600_000
    bars60.push({ ts: ts60, label: `h${i}`, session: "night", contract: "202501", open: close - 5, high, low, close, volume: 1200 })
    bars30.push({ ts: ts60, label: `m${i}a`, session: "night", contract: "202501", open: close - 5, high, low, close, volume: 600 })
    bars30.push({ ts: ts60 + 1800_000, label: `m${i}b`, session: "night", contract: "202501", open: close - 5, high, low, close, volume: 600 })
  }
  const nowMs = bars60[bars60.length - 1].ts + 70 * 60_000
  const makePreloaded = (lastPrice) => ({
    market: { id: "tmf", cid: "TMF", symbol: "TMFA5", displayName: "微型台指", pointValue: 10, rtPts: 9.2, contractMonth: "202501" },
    liveQuote: { lastPrice, refPrice: 22300, diff: Number(lastPrice) - 22300, diffRate: 0, activeSession: "夜盤", quoteDate: "20241221", quoteTime: "002216" },
    bars60m: bars60,
    bars30m: bars30,
    rollover: { rolled60m: false, rollSpread60m: 0, rolled30m: false, rollSpread30m: 0 },
    nextStoredState: { contract: "202501", updatedAt: "2024-12-21T00:22:16+08:00", bars60m: [], bars30m: [] },
  })
  return { bars60, bars30, nowMs, makePreloaded }
}

function makeFreshKvEnv(coreUsedMarginNtd, nowMs, initialDivState = null, staticMarginPerContractNtd = null) {
  const store = new Map()
  store.set("core_risk_state_v1", {
    capitalNtd: 1400000,
    coreUsedMarginNtd,
    staticMarginPerContractNtd,
    maxAccountMarginPct: 0.35,
    updatedAt: new Date(nowMs - 60_000).toISOString(),
  })
  store.set("div_bars_v1:tmf", {
    bars60m: [],
    bars30m: [],
    divState: initialDivState || createEmptyDivergenceState(1400000),
  })
  return {
    store,
    env: {
      ALERT_STATE: {
        get: async (k, opt) => {
          const v = store.get(k) ?? null
          if (v === null) return null
          const isJson = opt === "json" || (opt && typeof opt === "object" && opt.type === "json")
          return isJson ? structuredClone(v) : JSON.stringify(v)
        },
        put: async (k, v) => {
          store.set(k, typeof v === "string" ? JSON.parse(v) : structuredClone(v))
        },
      },
    },
  }
}

test("P0 Round-5 v6 B1: RSI FILTERED_OUT (livePrice=23000 & 22010) locks 0 lots in riskPlan/summary/approvedAlerts, removes pending, 0 dispatches", async () => {
  const { nowMs, makePreloaded } = buildRound5RsiFixture()

  // Sanity: 22300 -> 2 lots, 22370 -> 1 lot
  const s22300 = await runDivergenceScan({
    market: "tmf", engines: "rsi60,obv30", capitalNtd: 1400000, coreUsedMarginNtd: 0,
    preloadedBars: makePreloaded(22300), nowMs,
  })
  assert.equal(s22300.engines.rsi60.verdict, "LONG_SIGNAL")
  assert.equal(s22300.engines.rsi60.riskPlan.maxContracts, 2)
  assert.equal(s22300.approvedAlerts.rsi60?.contracts, 2)
  assert.equal(s22300.nextStoredState.divState.rsi60.pending?.contracts, 2)
  assert.equal(decideDivCronAlerts(s22300, { mktKey: "TMF", session: "night" }).dispatches.length, 1)

  const s22370 = await runDivergenceScan({
    market: "tmf", engines: "rsi60,obv30", capitalNtd: 1400000, coreUsedMarginNtd: 0,
    preloadedBars: makePreloaded(22370), nowMs,
  })
  assert.equal(s22370.engines.rsi60.verdict, "LONG_SIGNAL")
  assert.equal(s22370.engines.rsi60.riskPlan.maxContracts, 1)
  assert.equal(s22370.approvedAlerts.rsi60?.contracts, 1)
  assert.equal(s22370.nextStoredState.divState.rsi60.pending?.contracts, 1)
  assert.equal(decideDivCronAlerts(s22370, { mktKey: "TMF", session: "night" }).dispatches.length, 1)

  // B1 counterexamples: 23000 (stopDist 990 > maxRisk, risk 9992 > 7000) & 22010 (stopDist 0 <= 0)
  for (const badPx of [23000, 22010]) {
    const scan = await runDivergenceScan({
      market: "tmf", engines: "rsi60,obv30", capitalNtd: 1400000, coreUsedMarginNtd: 0,
      preloadedBars: makePreloaded(badPx), nowMs,
    })
    assert.equal(scan.engines.rsi60.verdict, "FILTERED_OUT", `livePrice=${badPx} must stay FILTERED_OUT`)
    assert.equal(scan.engines.rsi60.riskPlan.maxContracts, 0, `livePrice=${badPx} riskPlan.maxContracts must be 0`)
    assert.equal(scan.engines.rsi60.riskPlan.riskLocked, true, `livePrice=${badPx} riskPlan.riskLocked must be true`)
    assert.equal(scan.engines.rsi60.riskPlan.estTotalRiskNtd, 0)
    assert.equal(scan.engines.rsi60.riskPlan.estTotalMarginNtd, 0)
    if (badPx === 23000) {
      assert.equal(scan.engines.rsi60.riskPlan.riskPerContractNtd, 9992, "23000 live risk/contract must reflect 990+9.2pt = NT$9,992")
    }
    assert.equal(scan.approvedAlerts.rsi60, null, `livePrice=${badPx} approvedAlerts.rsi60 must be null`)
    assert.equal(scan.nextStoredState.divState.rsi60.pending, null, `livePrice=${badPx} pending order must be removed`)
    assert.equal(decideDivCronAlerts(scan, { mktKey: "TMF", session: "night" }).dispatches.length, 0)

    const rsiField = buildDivSummaryPayload(scan).discordEmbeds[0].fields.find((f) => f.name.includes("60m RSI"))
    assert.ok(rsiField, "RSI60 summary field must exist")
    assert.ok(!rsiField.value.includes("建議"), `livePrice=${badPx} RSI summary must NEVER recommend contracts`)
    assert.ok(!rsiField.value.includes("+2 口"), `livePrice=${badPx} RSI summary must NEVER show +2 lots`)
    assert.ok(rsiField.value.includes("🔒"), `livePrice=${badPx} RSI summary must show locked icon`)

    // Formal Worker buildDivQueryResponse check
    const { env } = makeFreshKvEnv(0, nowMs)
    const qRes = await buildDivQueryResponse("tmf", "rsi60,obv30", env, { nowMs, preloadedBars: makePreloaded(badPx) })
    assert.equal(qRes.divData.engines.rsi60.verdict, "FILTERED_OUT")
    assert.equal(qRes.divData.engines.rsi60.riskPlan.maxContracts, 0)
    assert.equal(qRes.divData.approvedAlerts.rsi60, null)
    assert.equal(qRes.divData.nextStoredState.divState.rsi60.pending, null)
    const qRsiField = qRes.embeds[0].fields.find((f) => f.name.includes("60m RSI"))
    assert.ok(!qRsiField.value.includes("建議"))
    assert.ok(qRsiField.value.includes("🔒"))
  }
})

test("P0 Round-5 v6 B2: OBV armed 1-lot rescan after CORE drops 440k -> 0 stays capped at 1 lot in riskPlan, verdictDetail & summary with 0 new approvals", async () => {
  const verifyB2Pair = async (bars30, nowMs, label) => {
    const bars60 = []
    for (let i = 0; i + 1 < bars30.length; i += 2) {
      const a = bars30[i]
      const b = bars30[i + 1]
      bars60.push({
        ts: a.ts, label: a.label, session: a.session, contract: a.contract,
        open: a.open, high: Math.max(a.high, b.high), low: Math.min(a.low, b.low), close: b.close, volume: a.volume + b.volume,
      })
    }
    const lastPx = bars30[bars30.length - 1].close
    const preloadedBars = {
      market: { id: "tmf", cid: "TMF", symbol: "TMFH4", displayName: "微型台指", pointValue: 10, rtPts: 9.2, contractMonth: bars30[bars30.length - 1].contract },
      liveQuote: { lastPrice: lastPx, refPrice: lastPx, diff: 0, diffRate: 0, activeSession: "夜盤", quoteDate: "20240815", quoteTime: "170100" },
      bars60m: bars60,
      bars30m: bars30,
      rollover: { rolled60m: false, rollSpread60m: 0, rolled30m: false, rollSpread30m: 0 },
      nextStoredState: { contract: bars30[bars30.length - 1].contract, updatedAt: new Date(nowMs).toISOString(), bars60m: [], bars30m: [] },
    }
    const initState = createEmptyDivergenceState(1400000)
    initState.obv30.lastProcessedTs = bars30[bars30.length - 2].ts
    if (bars60.length >= 2) initState.rsi60.lastProcessedTs = bars60[bars60.length - 1].ts

    // Scan 1: CORE = 440,000, staticMargin = 35,050 -> arms 1 lot (490k - 440k = 50k -> 1 lot)
    const scan1 = await runDivergenceScan({
      market: "tmf", engines: "obv30", capitalNtd: 1400000, coreUsedMarginNtd: 440000,
      staticMarginPerContractNtd: 35050, storedState: { divState: initState }, preloadedBars, nowMs,
    })
    assert.equal(scan1.engines.obv30.verdict, "ARMED_BOS_WATCH", `${label} scan1 must arm OBV`)
    assert.equal(scan1.nextStoredState.divState.obv30.armed?.contracts, 1, `${label} scan1 armed must be 1 lot`)
    assert.equal(scan1.engines.obv30.riskPlan.maxContracts, 1, `${label} scan1 riskPlan must be 1 lot`)
    assert.equal(scan1.approvedAlerts.obv30Armed?.contracts, 1, `${label} scan1 approved must be 1 lot`)

    // Scan 2: Same bar, preserve state, drop CORE from 440,000 to 0 -> MUST stay capped at 1 lot & 0 new approvals!
    const scan2 = await runDivergenceScan({
      market: "tmf", engines: "obv30", capitalNtd: 1400000, coreUsedMarginNtd: 0,
      staticMarginPerContractNtd: 35050, storedState: scan1.nextStoredState, preloadedBars, nowMs,
    })
    assert.equal(scan2.engines.obv30.verdict, "ARMED_BOS_WATCH", `${label} scan2 stays ARMED_BOS_WATCH`)
    assert.equal(scan2.nextStoredState.divState.obv30.armed?.contracts, 1, `${label} scan2 armed slot stays 1 lot`)
    assert.equal(scan2.approvedAlerts.obv30Armed, null, `${label} scan2 must NOT emit new armed approval`)
    assert.equal(scan2.engines.obv30.riskPlan.maxContracts, 1, `${label} scan2 riskPlan must stay capped at 1 lot (NEVER 2!)`)
    assert.equal(scan2.engines.obv30.riskPlan.estTotalMarginNtd, 35050, `${label} scan2 margin must reflect 1 lot`)
    assert.equal(scan2.engines.obv30.riskPlan.estTotalRiskNtd, scan2.engines.obv30.riskPlan.riskPerContractNtd)
    assert.ok(scan2.engines.obv30.verdictDetail.includes("口數 1 口"), `${label} verdictDetail must sync 口數 1 口`)
    assert.ok(!scan2.engines.obv30.verdictDetail.includes("口數 2 口"), `${label} verdictDetail must NEVER show 口數 2 口`)
    const sum2Text = JSON.stringify(buildDivSummaryPayload(scan2).discordEmbeds)
    assert.ok(sum2Text.includes("+1 口"), `${label} summary must show +1 口`)
    assert.ok(!sum2Text.includes("+2 口"), `${label} summary must NEVER show +2 口`)

    // Formal Worker buildDivQueryResponse check across KV update 440k -> 0
    const { store, env } = makeFreshKvEnv(440000, nowMs, initState, 35050)
    const w1 = await buildDivQueryResponse("tmf", "obv30", env, { nowMs, preloadedBars })
    assert.equal(w1.divData.engines.obv30.riskPlan.maxContracts, 1)
    assert.equal(w1.divData.approvedAlerts.obv30Armed?.contracts, 1)
    store.set("core_risk_state_v1", {
      capitalNtd: 1400000, coreUsedMarginNtd: 0, staticMarginPerContractNtd: 35050,
      maxAccountMarginPct: 0.35, updatedAt: new Date(nowMs - 30_000).toISOString(),
    })
    const w2 = await buildDivQueryResponse("tmf", "obv30", env, { nowMs, preloadedBars })
    assert.equal(w2.divData.nextStoredState.divState.obv30.armed?.contracts, 1)
    assert.equal(w2.divData.engines.obv30.riskPlan.maxContracts, 1)
    assert.equal(w2.divData.approvedAlerts.obv30Armed, null)
    assert.ok(!JSON.stringify(w2.embeds).includes("+2 口"))
    assert.ok(JSON.stringify(w2.embeds).includes("+1 口"))
  }

  // Part A: Self-contained synthetic 85-bar OBV bullish divergence (pivotLeft=5, pivotRight=3 -> p1=60, p2=81, confirm=84!)
  const t0 = 1723526100000
  const syn30 = []
  for (let i = 0; i < 85; i++) {
    let open = 23600
    let close = 23600
    let low = 23570
    let high = 23630
    let volume = 1000
    if (i < 55) {
      close = 23600 + (i % 2 === 0 ? 15 : -15)
      open = close - 5
      low = close - 30
      high = close + 30
      volume = 1000
    } else if (i >= 55 && i <= 63) {
      close = 23600 - (i - 54) * 20
      if (i === 60) { close = 23450; low = 23420; high = 23490 }
      else if (i > 60) { close = 23480 + (i - 60) * 35; low = close - 20; high = close + 30 }
      else { low = close - 20; high = close + 25 }
      open = close - 5
      volume = i <= 60 ? 5000 : 12000
    } else if (i >= 64 && i <= 75) {
      close = 23560 + (i - 63) * 7
      open = close - 5
      low = close - 20
      high = i === 70 ? 23660 : close + 25
      volume = 8000
    } else if (i >= 76 && i <= 80) {
      close = 23620 - (i - 75) * 30
      open = close + 5
      low = close - 20
      high = close + 25
      volume = 200
    } else if (i === 81) {
      close = 23440; open = 23470; low = 23400; high = 23480; volume = 200
    } else {
      // i = 82, 83, 84: 3 higher lows after p2=81 so confirmIdx = 81 + 3 = 84!
      close = 23480 + (i - 81) * 25
      open = close - 10
      low = close - 25
      high = close + 25
      volume = 3000
    }
    syn30.push({ ts: t0 + i * 1800_000, label: `s${i}`, session: "night", contract: "202408", open, high, low, close, volume })
  }

  await verifyB2Pair(syn30, syn30[84].ts + 31 * 60_000, "Synthetic-OBV30")

  // Part B: Exact AuditPack data/alert_v4_tmf_30m.csv slice (2024-08-13 13:15 .. 2024-08-15 16:30, 81 bars)
  const csvPath = fileURLToPath(new URL("../../data/alert_v4_tmf_30m.csv", import.meta.url))
  if (fs.existsSync(csvPath)) {
    const lines = fs.readFileSync(csvPath, "utf8").trim().split(/\r?\n/)
    const real81 = []
    for (let idx = 1; idx < lines.length; idx++) {
      const cols = lines[idx].split(",")
      const bucket = cols[0]
      if (bucket >= "2024-08-13 13:15" && bucket <= "2024-08-15 16:30") {
        real81.push({
          ts: Date.parse(bucket.replace(" ", "T") + ":00+08:00"),
          label: bucket,
          session: cols[3] === "1" ? "day" : "night",
          contract: cols[2],
          open: Number(cols[4]),
          high: Number(cols[5]),
          low: Number(cols[6]),
          close: Number(cols[7]),
          volume: Number(cols[10]),
        })
      }
    }
    assert.equal(real81.length, 81, "Real TMF CSV 2024-08-13 13:15..2024-08-15 16:30 must contain 81 bars")
    await verifyB2Pair(real81, real81[real81.length - 1].ts + 31 * 60_000, "Real-CSV-81bar")
  }
})

test("P0 Round-5 v6 B3: missing contracts key on rsi60.pending & obv30.armed fails CLOSED (0 ENTRY, cancelled) in risk-sizing, state machine & formal Worker", async () => {
  // 1. Direct computeDivergenceRiskPlan with explicit { precommittedContracts: undefined } -> 0 lots!
  const rpUndef = computeDivergenceRiskPlan({
    entryPrice: 22000, stopDist: 80, capitalNtd: 1400000, precommittedContracts: undefined,
  })
  assert.equal(rpUndef.maxContracts, 0)
  assert.equal(rpUndef.riskLocked, true)
  assert.equal(rpUndef.capBinding, "invalid_input_fail_closed")

  // 2. Exact 86-bar fixture from Round-5 B3 (O=22100, H=22150, L=22050, C=22120)
  const t0 = 1734000000000
  const bars60 = []
  const bars30 = []
  for (let i = 0; i < 86; i++) {
    bars60.push({ ts: t0 + i * 3600_000, label: `h${i}`, session: "day", contract: "202501", open: 22100, high: 22150, low: 22050, close: 22120, volume: 500 })
    bars30.push({ ts: t0 + i * 1800_000, label: `m${i}`, session: "day", contract: "202501", open: 22100, high: 22150, low: 22050, close: 22120, volume: 500 })
  }

  // Missing contracts on rsi60.pending -> 0 ENTRY, pending cancelled!
  const stRsiMissing = createEmptyDivergenceState(1400000)
  stRsiMissing.rsi60.lastProcessedTs = bars60[84].ts
  stRsiMissing.rsi60.pending = { signalId: "b3_rsi_missing", slPx: 22000, atrRef: 100 }
  const smRsi = advanceDivergenceStateMachine(stRsiMissing, bars60, [], { coreUsedMarginNtd: 0 })
  assert.equal(smRsi.state.rsi60.pos, null)
  assert.equal(smRsi.state.rsi60.pending, null)
  assert.equal(smRsi.actions.filter((a) => a.type === "ENTRY").length, 0)
  assert.ok(smRsi.actions.some((a) => a.type === "RESTING_ORDER_CANCELLED_INVALID" && a.engine === "rsi60"))

  // Missing contracts on obv30.armed -> 0 ENTRY, armed cancelled!
  const stObvMissing = createEmptyDivergenceState(1400000)
  stObvMissing.obv30.lastProcessedTs = bars30[84].ts
  stObvMissing.obv30.armed = { signalId: "b3_obv_missing", slPx: 22000, trigPx: 22120 }
  const smObv = advanceDivergenceStateMachine(stObvMissing, [], bars30, { coreUsedMarginNtd: 0 })
  assert.equal(smObv.state.obv30.pos, null)
  assert.equal(smObv.state.obv30.armed, null)
  assert.equal(smObv.actions.filter((a) => a.type === "ENTRY").length, 0)
  assert.ok(smObv.actions.some((a) => a.type === "RESTING_ORDER_CANCELLED_INVALID" && a.engine === "obv30"))

  // Formal Worker buildDivQueryResponse verification for BOTH missing-contracts resting orders
  const nowMs60 = bars60[85].ts + 70 * 60_000
  const preloadedB3 = {
    market: { id: "tmf", cid: "TMF", symbol: "TMFA5", displayName: "微型台指", pointValue: 10, rtPts: 9.2, contractMonth: "202501" },
    liveQuote: { lastPrice: 22120, refPrice: 22120, diff: 0, diffRate: 0, activeSession: "日盤", quoteDate: "20241221", quoteTime: "100000" },
    bars60m: bars60,
    bars30m: bars30,
    rollover: { rolled60m: false, rollSpread60m: 0, rolled30m: false, rollSpread30m: 0 },
    nextStoredState: { contract: "202501", updatedAt: new Date(nowMs60).toISOString(), bars60m: [], bars30m: [] },
  }
  const stWorkerRsi = createEmptyDivergenceState(1400000)
  stWorkerRsi.rsi60.lastProcessedTs = bars60[84].ts
  stWorkerRsi.obv30.lastProcessedTs = bars30[85].ts
  stWorkerRsi.rsi60.pending = { signalId: "b3_w_rsi", slPx: 22000, atrRef: 100 }
  const { env: envWRsi } = makeFreshKvEnv(0, nowMs60, stWorkerRsi)
  const qRsi = await buildDivQueryResponse("tmf", "rsi60,obv30", envWRsi, { nowMs: nowMs60, preloadedBars: preloadedB3 })
  assert.equal(qRsi.divData.nextStoredState.divState.rsi60.pos, null)
  assert.equal(qRsi.divData.nextStoredState.divState.rsi60.pending, null)
  assert.equal(qRsi.divData.stateMachineActions.filter((a) => a.type === "ENTRY").length, 0)

  const stWorkerObv = createEmptyDivergenceState(1400000)
  stWorkerObv.rsi60.lastProcessedTs = bars60[85].ts
  stWorkerObv.obv30.lastProcessedTs = bars30[84].ts
  stWorkerObv.obv30.armed = { signalId: "b3_w_obv", slPx: 22000, trigPx: 22120 }
  const { env: envWObv } = makeFreshKvEnv(0, nowMs60, stWorkerObv)
  const qObv = await buildDivQueryResponse("tmf", "rsi60,obv30", envWObv, { nowMs: nowMs60, preloadedBars: preloadedB3 })
  assert.equal(qObv.divData.nextStoredState.divState.obv30.pos, null)
  assert.equal(qObv.divData.nextStoredState.divState.obv30.armed, null)
  assert.equal(qObv.divData.stateMachineActions.filter((a) => a.type === "ENTRY").length, 0)

  // Control: explicit contracts: 1 enters EXACTLY 1 lot for both engines
  const stRsiOk = createEmptyDivergenceState(1400000)
  stRsiOk.rsi60.lastProcessedTs = bars60[84].ts
  stRsiOk.rsi60.pending = { signalId: "b3_rsi_ok", slPx: 22000, atrRef: 100, contracts: 1 }
  const smRsiOk = advanceDivergenceStateMachine(stRsiOk, bars60, [], { coreUsedMarginNtd: 0 })
  assert.equal(smRsiOk.state.rsi60.pos?.contracts, 1)

  const stObvOk = createEmptyDivergenceState(1400000)
  stObvOk.obv30.lastProcessedTs = bars30[84].ts
  stObvOk.obv30.armed = { signalId: "b3_obv_ok", slPx: 22000, trigPx: 22120, contracts: 1 }
  const smObvOk = advanceDivergenceStateMachine(stObvOk, [], bars30, { coreUsedMarginNtd: 0 })
  assert.equal(smObvOk.state.obv30.pos?.contracts, 1)
})

test("P0 Round-5 v6 B4: invalid rsiRiskPct/rsiNotionalCap/obvRiskPct/obvNotionalCap & invalid liveQuote.lastPrice ALL fail CLOSED (0 lots, 0 dispatches, synced copy)", async () => {
  const { bars60, bars30, nowMs, makePreloaded } = buildRound5RsiFixture()
  const badValues = [null, [0], Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]

  // 1. runDivergenceScan risk param corruption (one field at a time)
  for (const field of ["rsiRiskPct", "rsiNotionalCap", "obvRiskPct", "obvNotionalCap"]) {
    for (const badVal of badValues) {
      const scan = await runDivergenceScan({
        market: "tmf", engines: "rsi60,obv30", capitalNtd: 1400000, coreUsedMarginNtd: 0,
        [field]: badVal,
        preloadedBars: makePreloaded(22370),
        nowMs,
      })
      assert.equal(scan.riskControls.riskStateValid, false, `${field}=${String(badVal)} must invalidate riskState`)
      assert.equal(scan.engines.rsi60.verdict, "RISK_LOCKED", `${field}=${String(badVal)} must lock rsi60`)
      assert.equal(scan.engines.obv30.verdict, "RISK_LOCKED", `${field}=${String(badVal)} must lock obv30`)
      assert.equal(scan.engines.rsi60.riskPlan.maxContracts, 0)
      assert.equal(scan.engines.rsi60.riskPlan.riskLocked, true)
      assert.ok(!scan.engines.rsi60.verdictTitle.includes("觸發"))
      assert.ok(!scan.engines.rsi60.verdictDetail.includes("可下"))
      assert.equal(scan.approvedAlerts.rsi60, null)
      assert.equal(scan.nextStoredState.divState.rsi60.pending, null)
      assert.equal(decideDivCronAlerts(scan, { mktKey: "TMF", session: "night" }).dispatches.length, 0)
      assert.ok(!JSON.stringify(buildDivSummaryPayload(scan).discordEmbeds).includes("建議"))
    }
  }

  // 2. Worker preloadedBars with invalid liveQuote.lastPrice (null, [0], NaN, Infinity, 0, -10) -> NEVER fall back to bar close!
  for (const badPx of [null, [0], Number.NaN, Number.POSITIVE_INFINITY, 0, -10]) {
    const { env } = makeFreshKvEnv(0, nowMs)
    const qRes = await buildDivQueryResponse("tmf", "rsi60,obv30", env, {
      nowMs,
      preloadedBars: makePreloaded(badPx),
    })
    assert.equal(qRes.divData.riskControls.riskStateValid, false, `lastPrice=${String(badPx)} must invalidate riskState`)
    assert.equal(qRes.divData.engines.rsi60.verdict, "RISK_LOCKED", `lastPrice=${String(badPx)} must lock rsi60`)
    assert.equal(qRes.divData.engines.obv30.verdict, "RISK_LOCKED", `lastPrice=${String(badPx)} must lock obv30`)
    assert.equal(qRes.divData.engines.rsi60.riskPlan.maxContracts, 0)
    assert.equal(qRes.divData.engines.rsi60.riskPlan.riskLocked, true)
    assert.equal(qRes.divData.approvedAlerts.rsi60, null)
    assert.equal(qRes.divData.nextStoredState.divState.rsi60.pending, null)
    assert.equal(decideDivCronAlerts(qRes.divData, { mktKey: "TMF", session: "night" }).dispatches.length, 0)
    assert.ok(!JSON.stringify(qRes.embeds).includes("建議"))

    // Direct evaluator calls with explicit invalid livePrice must ALSO fail CLOSED!
    const directRsi = evaluateRsi60mImmediate2R(bars60, { livePrice: badPx })
    assert.equal(directRsi.verdict, "RISK_LOCKED")
    assert.equal(directRsi.riskPlan.maxContracts, 0)
    const directObv = evaluateObv30mNecklineBos(bars30, { livePrice: badPx })
    assert.equal(directObv.verdict, "RISK_LOCKED")
    assert.equal(directObv.riskPlan.maxContracts, 0)
  }
})




