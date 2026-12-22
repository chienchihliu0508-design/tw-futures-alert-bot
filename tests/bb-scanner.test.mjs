import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeBBHysteresis,
  buildPanamaContinuous,
  computeHorizonHysteresis,
  tagDuplicateUnderlyingGroups,
  thirdWednesdayIso,
  validateRiskParams,
} from "../src/scan-ssf-bb.mjs";
import { buildBBFlipPayload, buildBBSummaryPayload } from "../src/formatters-bb.mjs";
import apiHandler from "../web-bb/api/scan-bb.mjs";
import {
  buildOrderNote,
  createRadarController,
  getCopyPlanState,
  validateScanInputs,
} from "../web-bb/public/radar-state.js";

function makeBars({ count = 120, basePrice = 100, trend = 0, lastShock = 0 } = {}) {
  const bars = [];
  for (let i = 0; i < count; i++) {
    let px = basePrice + (i % 3) * 0.2 + i * trend;
    if (i === count - 1) px += lastShock;
    bars.push({
      date: `2026-08-${String((i % 28) + 1).padStart(2, "0")}`,
      contractDate: "202612",
      open: px - 0.5,
      high: px + 0.5,
      low: px - 1,
      close: px,
      rawClose: px,
      rawOpen: px - 0.5,
      volume: 1500,
    });
  }
  return bars;
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMockJsonRes(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

function makeMockPayload({ riskPct = 0.01, capitalNtd = 1_400_000, scannedAt = "2026-12-22T14:00:00+08:00", hsfContracts = 2 } = {}) {
  const budget = Math.round(capitalNtd * riskPct);
  const items = [
    {
      cid: "HSF",
      stockId: "2618",
      name: "長榮航期",
      contractCode: "HSFA7-F",
      lastDate: "2026-12-22",
      lastPrice: 41.2,
      diff: 0.4,
      diffRate: 0.98,
      verdict: "HOLD_LONG",
      actionLabel: "多頭續抱 3/3（退場防線 38.0）",
      activeCount: 3,
      totalHorizons: 3,
      allocationPct: 100,
      nearestEntryBand: null,
      nearestExitBand: 38.0,
      riskPlan: {
        verified: true,
        shares: 2000,
        capitalNtd,
        riskPct,
        riskBudgetNtd: budget,
        riskPerContractNtd: 6388,
        maxContracts: hsfContracts,
        riskLocked: hsfContracts <= 0,
      },
      executionSpec: {
        quoteSourceCode: "HSFA7-F",
        quoteSourceLabel: "長榮航期 (HSFA7-F)",
        tradeContractCode: "HSFA7-F",
        tradeContractName: "長榮航期 (HSF)",
        multiplierLabel: "2,000 股 / 口",
        verified: true,
        canGenerateOrderText: true,
        blockOrderReason: null,
        riskCapContracts: hsfContracts,
        actionContracts: hsfContracts,
        isUsingMiniAlternative: false,
        unitText: "口 (HSF)",
      },
      horizons: [],
      chartBars: [],
    },
    {
      cid: "TX",
      stockId: "TAIEX",
      name: "台指期 / 微台",
      contractCode: "TXFA7-F",
      lastDate: "2026-12-22",
      lastPrice: 23000,
      diff: -120,
      diffRate: -0.52,
      verdict: "FLAT",
      actionLabel: "空手觀望",
      activeCount: 0,
      totalHorizons: 3,
      allocationPct: 0,
      nearestEntryBand: 23450,
      nearestExitBand: null,
      riskPlan: {
        verified: true,
        shares: 10,
        capitalNtd,
        riskPct,
        riskBudgetNtd: budget,
        riskPerContractNtd: 15000,
        maxContracts: Math.floor(budget / 15000),
        riskLocked: Math.floor(budget / 15000) <= 0,
      },
      executionSpec: {
        quoteSourceCode: "TXFA7-F",
        quoteSourceLabel: "大台指報價 (TXFA7-F)",
        tradeContractCode: "TMFA7-F",
        tradeContractName: "微型臺指期貨 (TMF)",
        multiplierLabel: "NT$10 / 點",
        verified: true,
        canGenerateOrderText: true,
        blockOrderReason: null,
        riskCapContracts: Math.floor(budget / 15000),
        actionContracts: 0,
        isUsingMiniAlternative: false,
        unitText: "口微台 (TMF)",
      },
      horizons: [],
      chartBars: [],
    },
  ];
  return {
    ok: true,
    scannedAt,
    clock: { iso: scannedAt, isDayOpen: false, isPreCloseWindow: false },
    riskConfig: { capitalNtd, riskPct, riskBudgetNtd: budget },
    counts: { total: items.length, totalListedTaifex: 200, newBuy: 0, newExit: 0, holdLong: 1, watchNearBuy: 0, flat: 1 },
    duplicateUnderlyingGroups: [],
    items,
    recentFlips: [],
  };
}

function makeMockRes() {
  const headers = {};
  let statusCode = 200;
  let body = null;
  return {
    headers,
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
    setHeader(k, v) {
      headers[k] = v;
    },
    status(code) {
      statusCode = code;
      return this;
    },
    json(obj) {
      body = obj;
      return this;
    },
  };
}

// ============================================================
// Core Engine Tests
// ============================================================

test("thirdWednesdayIso computes exact TAIFEX monthly expiry dates", () => {
  assert.equal(thirdWednesdayIso("202612"), "2026-12-16");
  assert.equal(thirdWednesdayIso("202601"), "2026-01-21");
  assert.equal(thirdWednesdayIso("202701"), "2027-01-20");
});

test("buildPanamaContinuous eliminates artificial rollover gap while preserving latest market price", () => {
  const map = new Map([
    ["2026-12-15", new Map([
      ["202612", { date: "2026-12-15", contractDate: "202612", open: 100, high: 102, low: 99, close: 100, volume: 500 }],
      ["202701", { date: "2026-12-15", contractDate: "202701", open: 105, high: 106, low: 104, close: 105, volume: 200 }],
    ])],
    ["2026-12-16", new Map([
      ["202612", { date: "2026-12-16", contractDate: "202612", open: 101, high: 102, low: 100, close: 101, volume: 100 }],
      ["202701", { date: "2026-12-16", contractDate: "202701", open: 106, high: 108, low: 105, close: 107, volume: 900 }],
    ])],
  ]);
  const { bars, rolloverCount } = buildPanamaContinuous(map);
  assert.equal(rolloverCount, 1);
  assert.equal(bars.length, 2);
  assert.equal(bars[0].close, 105);
  assert.equal(bars[1].close, 107);
  assert.equal(bars[1].contractDate, "202701");
});

test("computeHorizonHysteresis is strictly causal (zero lookahead) and holds inside buffer", () => {
  const base = [];
  for (let i = 0; i < 60; i++) {
    base.push(100 + Math.sin(i / 5) * 4 + i * 0.25);
  }
  const r1 = computeHorizonHysteresis(base, 20, 1.0);
  const shocked = base.slice();
  for (let i = 45; i < shocked.length; i++) shocked[i] *= 0.4;
  const r2 = computeHorizonHysteresis(shocked, 20, 1.0);

  assert.deepEqual(r1.state.slice(0, 45), r2.state.slice(0, 45));
  assert.deepEqual(r1.flips.slice(0, 45), r2.flips.slice(0, 45));
});

test("analyzeBBHysteresis and Discord formatters produce actionable BUY/EXIT payloads", () => {
  const bars = makeBars({ count: 120, basePrice: 100, lastShock: 12 });
  const def = { cid: "TEST", stockId: "2330", name: "測試期", sector: "半導體", kindId: "4", defaultShares: 2000, officialRegistryVerified: true };
  const item = analyzeBBHysteresis(def, bars, null, null, { strategy: "bb_multi_lo", capitalNtd: 1_400_000, riskPct: 0.01 }, 2);
  assert.equal(item.verdict, "NEW_BUY");
  assert.equal(item.activeCount, 3);
  assert.deepEqual(item.newBuys, [20, 50, 100]);

  const flipPayload = buildBBFlipPayload([item], "2026-12-22 14:00:00 +08:00", "BB Multi");
  assert.equal(flipPayload.discordEmbeds.length, 1);
  assert.ok(flipPayload.discordEmbeds[0].title.includes("進多"));

  const sumPayload = buildBBSummaryPayload({
    scannedAt: "2026-12-22T14:00:00+08:00",
    strategyMeta: { name: "BB Multi" },
    counts: { total: 1, newBuy: 1, newExit: 0, holdLong: 0, watchNearBuy: 0, flat: 0 },
    items: [item],
  });
  assert.equal(sumPayload.discordEmbeds.length, 1);
  assert.ok(sumPayload.telegramHtml.includes("tw-bb-hyst-radar.vercel.app"));
});

// ============================================================
// Audit Finding 01 — Out-of-order Race & Swapped Success/Failure Order
// ============================================================

test("Audit #01: slower older 5% scan CANNOT overwrite newer faster 0.2% scan and Copy is disabled while loading", async () => {
  const calls = [];
  const ctrl = createRadarController({
    fetcher(url, init) {
      const def = makeDeferred();
      calls.push({ url, signal: init.signal, def });
      return def.promise;
    },
  });

  // Prime with initial 1% data and open HSF drawer so copy state is observable
  const p0 = ctrl.requestScan({ mode: "core", strategy: "bb_multi_lo", custom: "", capitalRaw: "1400000", riskPctPctRaw: "1.0" });
  calls[0].def.resolve(makeMockJsonRes(200, makeMockPayload({ riskPct: 0.01, hsfContracts: 2 })));
  await p0;
  ctrl.setActiveCid("HSF");
  assert.equal(ctrl.getSnapshot().copyState.enabled, true);

  // Fire slow 5% request (#1), then immediately change to 0.2% (#2)
  const pSlow5 = ctrl.requestScan({ mode: "core", strategy: "bb_multi_lo", custom: "", capitalRaw: "1400000", riskPctPctRaw: "5.0" });
  assert.equal(ctrl.getSnapshot().isLoading, true);
  assert.equal(ctrl.getSnapshot().copyState.enabled, false);
  assert.ok(ctrl.getSnapshot().copyState.label.includes("停用複製"));

  const pFast02 = ctrl.requestScan({ mode: "core", strategy: "bb_multi_lo", custom: "", capitalRaw: "1400000", riskPctPctRaw: "0.2" });
  // Previous 5% request MUST have been aborted via AbortController
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(calls[2].signal.aborted, false);
  assert.equal(ctrl.getSnapshot().copyState.enabled, false);

  // Resolve newer 0.2% request FIRST
  calls[2].def.resolve(makeMockJsonRes(200, makeMockPayload({ riskPct: 0.002, hsfContracts: 0 })));
  const r2 = await pFast02;
  assert.equal(r2.ok, true);
  assert.equal(ctrl.getSnapshot().appData.riskConfig.riskPct, 0.002);
  assert.equal(ctrl.getSnapshot().appData.riskConfig.riskBudgetNtd, 2800);
  assert.equal(ctrl.getSnapshot().appData.items[0].riskPlan.maxContracts, 0);
  assert.equal(ctrl.getSnapshot().copyState.enabled, true);

  // Now simulate slow older 5% response arriving LATE (even ignoring abort)
  calls[1].def.resolve(makeMockJsonRes(200, makeMockPayload({ riskPct: 0.05, hsfContracts: 10 })));
  const r1 = await pSlow5;
  assert.equal(r1.staleIgnored, true);

  // State MUST remain strictly 0.2% / NT$2,800 / HSF 0 contracts (NOT 10 contracts!)
  const snap = ctrl.getSnapshot();
  assert.equal(snap.isLoading, false);
  assert.equal(snap.isStale, false);
  assert.equal(snap.appData.riskConfig.riskPct, 0.002);
  assert.equal(snap.appData.riskConfig.riskBudgetNtd, 2800);
  assert.equal(snap.appData.items[0].riskPlan.maxContracts, 0);
});

test("Audit #01 (swapped success/failure order): stale reject cannot spoil newer success, and stale success cannot clear newer failure", async () => {
  const calls = [];
  const ctrl = createRadarController({
    fetcher(url, init) {
      const def = makeDeferred();
      calls.push({ url, signal: init.signal, def });
      return def.promise;
    },
  });

  // Case A: older fails AFTER newer succeeds
  const pOldA = ctrl.requestScan({ mode: "core", strategy: "bb_multi_lo", custom: "", capitalRaw: "1400000", riskPctPctRaw: "5.0" });
  const pNewA = ctrl.requestScan({ mode: "core", strategy: "bb_multi_lo", custom: "", capitalRaw: "1400000", riskPctPctRaw: "0.2" });
  calls[1].def.resolve(makeMockJsonRes(200, makeMockPayload({ riskPct: 0.002, hsfContracts: 0 })));
  await pNewA;
  calls[0].def.reject(new Error("Simulated old network timeout"));
  const oldResA = await pOldA;
  assert.equal(oldResA.staleIgnored, true);
  assert.equal(ctrl.getSnapshot().isStale, false);
  assert.equal(ctrl.getSnapshot().appData.riskConfig.riskPct, 0.002);

  // Case B: newer fails FIRST -> stale lock engages -> older resolves late -> stale lock MUST stay active
  ctrl.setActiveCid("HSF");
  const pOldB = ctrl.requestScan({ mode: "core", strategy: "bb_multi_lo", custom: "", capitalRaw: "1400000", riskPctPctRaw: "5.0" });
  const pNewB = ctrl.requestScan({ mode: "core", strategy: "bb_multi_lo", custom: "", capitalRaw: "1400000", riskPctPctRaw: "0.5" });
  calls[3].def.resolve(makeMockJsonRes(502, { ok: false, error: "TAIFEX upstream unavailable" }));
  const newResB = await pNewB;
  assert.equal(newResB.ok, false);
  assert.equal(ctrl.getSnapshot().isStale, true);
  assert.equal(ctrl.getSnapshot().copyState.enabled, false);

  // Older slow 5% resolves late with 200 OK -> MUST be ignored; stale state stays locked!
  calls[2].def.resolve(makeMockJsonRes(200, makeMockPayload({ riskPct: 0.05, hsfContracts: 10 })));
  const oldResB = await pOldB;
  assert.equal(oldResB.staleIgnored, true);
  assert.equal(ctrl.getSnapshot().isStale, true);
  assert.equal(ctrl.getSnapshot().appData.riskConfig.riskPct, 0.002);
  assert.equal(ctrl.getSnapshot().copyState.enabled, false);
});

// ============================================================
// Audit Finding 02 — Zero / Negative / Blank / Out-of-range Validation
// ============================================================

test("Audit #02 (Frontend): rejects 0/negative/blank/out-of-range inputs BEFORE fetch and locks Copy", async () => {
  const invalidCases = [
    { capitalRaw: "1400000", riskPctPctRaw: "0", field: "riskPct" },
    { capitalRaw: "1400000", riskPctPctRaw: "-1", field: "riskPct" },
    { capitalRaw: "1400000", riskPctPctRaw: "", field: "riskPct" },
    { capitalRaw: "1400000", riskPctPctRaw: "0.1", field: "riskPct" },
    { capitalRaw: "1400000", riskPctPctRaw: "5.5", field: "riskPct" },
    { capitalRaw: "0", riskPctPctRaw: "1.0", field: "capital" },
    { capitalRaw: "-500000", riskPctPctRaw: "1.0", field: "capital" },
    { capitalRaw: "", riskPctPctRaw: "1.0", field: "capital" },
    { capitalRaw: "50000", riskPctPctRaw: "1.0", field: "capital" },
    { capitalRaw: "900000000", riskPctPctRaw: "1.0", field: "capital" },
  ];

  for (const c of invalidCases) {
    const v = validateScanInputs(c);
    assert.equal(v.ok, false, `Expected invalid for ${JSON.stringify(c)}`);
    assert.equal(v.field, c.field);
  }

  let fetchCount = 0;
  const ctrl = createRadarController({
    async fetcher() {
      fetchCount += 1;
      return makeMockJsonRes(200, makeMockPayload({ riskPct: 0.01 }));
    },
  });

  // Load valid baseline first
  await ctrl.requestScan({ mode: "core", strategy: "bb_multi_lo", custom: "", capitalRaw: "1400000", riskPctPctRaw: "1.0" });
  ctrl.setActiveCid("HSF");
  assert.equal(fetchCount, 1);
  assert.equal(ctrl.getSnapshot().copyState.enabled, true);

  // Typing 0 into riskPct MUST NOT issue any fetch and MUST lock displayed data as stale + disable Copy
  const resZero = await ctrl.requestScan({ mode: "core", strategy: "bb_multi_lo", custom: "", capitalRaw: "1400000", riskPctPctRaw: "0" });
  assert.equal(resZero.blockedByValidation, true);
  assert.equal(fetchCount, 1); // ZERO extra network requests!
  assert.equal(ctrl.getSnapshot().isStale, true);
  assert.equal(ctrl.getSnapshot().invalidField, "riskPct");
  assert.equal(ctrl.getSnapshot().copyState.enabled, false);
});

test("Audit #02 (Backend API): /api/scan-bb independently returns HTTP 400 for invalid explicit capital/riskPct", async () => {
  // Omitted params use defaults
  const defCheck = validateRiskParams({});
  assert.equal(defCheck.ok, true);
  assert.equal(defCheck.capitalNtd, 1_400_000);
  assert.equal(defCheck.riskPct, 0.01);

  const badUrls = [
    "/api/scan-bb?riskPct=0",
    "/api/scan-bb?riskPct=-0.01",
    "/api/scan-bb?riskPct=",
    "/api/scan-bb?riskPct=0.001",
    "/api/scan-bb?riskPct=0.06",
    "/api/scan-bb?capital=0",
    "/api/scan-bb?capital=-100000",
    "/api/scan-bb?capital=",
    "/api/scan-bb?capital=50000",
    "/api/scan-bb?capital=600000000",
  ];

  for (const url of badUrls) {
    const req = { method: "GET", url, headers: { host: "localhost" } };
    const res = makeMockRes();
    await apiHandler(req, res);
    assert.equal(res.statusCode, 400, `Expected HTTP 400 for ${url}, got ${res.statusCode}`);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.code, "INVALID_RISK_PARAMS");
  }
});

// ============================================================
// Audit Finding 03 — TX Quote vs Trade Spec, Empty-Position 0 Contracts, No Fake Mini, Unverified Lock
// ============================================================

test("Audit #03: TX flat 0/3 at 5% separates quote TXFA7-F from trade TMFA7-F (NT$10/pt) and prints 0 action contracts", () => {
  // Downtrend bars so all 3 horizons are strictly FLAT (0/3)
  const bars = makeBars({ count: 120, basePrice: 24000, trend: -8, lastShock: -300 });
  const txDef = { cid: "TX", stockId: "TAIEX", name: "台指期 / 微台", sector: "大盤指數", kindId: "1", defaultShares: 10, officialRegistryVerified: true };
  const liveQ = { SymbolID: "TXFA7-F", CRefPrice: "23000" };
  const txItem = analyzeBBHysteresis(txDef, bars, liveQ, null, { strategy: "bb_multi_lo", capitalNtd: 1_400_000, riskPct: 0.05 }, 2);

  assert.equal(txItem.activeCount, 0);
  assert.equal(txItem.executionSpec.quoteSourceCode, "TXFA7-F");
  assert.equal(txItem.executionSpec.tradeContractCode, "TMFA7-F");
  assert.equal(txItem.executionSpec.tradeContractName, "微型臺指期貨 (TMF)");
  assert.equal(txItem.executionSpec.multiplierLabel, "NT$10 / 點");
  assert.ok(txItem.executionSpec.riskCapContracts > 0);
  assert.equal(txItem.executionSpec.actionContracts, 0);

  const note = buildOrderNote(txItem, { capitalNtd: 1_400_000, riskPct: 0.05, riskBudgetNtd: 70_000 });
  assert.ok(note.includes("行情來源：大台指報價 (TXFA7-F)"));
  assert.ok(note.includes("實際交易契約：微型臺指期貨 (TMF) [TMFA7-F]｜契約乘數：NT$10 / 點"));
  assert.ok(note.includes("本次建議口數：0 口（空手觀望，不開倉）"));
  assert.ok(note.includes("若觸發進場風險上限參考："));
  assert.ok(!note.includes(`建議口數：${txItem.executionSpec.riskCapContracts} 口`));
});

test("Audit #03: HSF without a TAIFEX-listed mini does NOT fabricate miniEstimate; CDF with listed QFF does", () => {
  const bars = makeBars({ count: 120, basePrice: 40, lastShock: 8 }); // sharp breakout -> wide stopDist so 1 contract > NT$2,800
  const hsfDef = { cid: "HSF", stockId: "2618", name: "長榮航期", sector: "航運", kindId: "4", defaultShares: 2000, officialRegistryVerified: true };
  const hsfItem = analyzeBBHysteresis(
    hsfDef,
    bars,
    { SymbolID: "HSFA7-F" },
    null,
    { strategy: "bb_multi_lo", capitalNtd: 1_400_000, riskPct: 0.002, listedMiniDef: null },
    1
  );
  assert.equal(hsfItem.riskPlan.riskLocked, true);
  assert.equal(hsfItem.riskPlan.maxContracts, 0);
  assert.equal(hsfItem.riskPlan.miniEstimate, undefined);
  assert.equal(hsfItem.executionSpec.isUsingMiniAlternative, false);
  assert.equal(hsfItem.executionSpec.riskCapContracts, 0);
  assert.equal(hsfItem.executionSpec.actionContracts, 0);

  // CDF (2330) with an actual listed TAIFEX mini contract QFF
  const cdfBars = makeBars({ count: 120, basePrice: 1000, lastShock: 60 });
  const cdfDef = { cid: "CDF", stockId: "2330", name: "台積電期", sector: "半導體", kindId: "4", defaultShares: 2000, officialRegistryVerified: true };
  const cdfItem = analyzeBBHysteresis(
    cdfDef,
    cdfBars,
    { SymbolID: "CDFA7-F" },
    null,
    {
      strategy: "bb_multi_lo",
      capitalNtd: 1_400_000,
      riskPct: 0.01,
      listedMiniDef: { cid: "QFF", name: "小型台積電期", contractCode: "QFFA7-F" },
    },
    1
  );
  assert.equal(cdfItem.riskPlan.riskLocked, true);
  assert.equal(cdfItem.riskPlan.miniEstimate.cid, "QFF");
  assert.equal(cdfItem.executionSpec.isUsingMiniAlternative, true);
  assert.equal(cdfItem.executionSpec.tradeContractCode, "QFFA7-F");
  assert.ok(cdfItem.executionSpec.actionContracts > 0);
});

test("Audit #03: unverified adjusted contract disables order text generation and Copy button", () => {
  const bars = makeBars({ count: 120, basePrice: 120, lastShock: 10 });
  const adjDef = { cid: "CD1", stockId: "2330", name: "台積電期調整", sector: "自選股期", kindId: "4", defaultShares: null, officialRegistryVerified: false };
  const item = analyzeBBHysteresis(adjDef, bars, { SymbolID: "CD1A7-F" }, null, { strategy: "bb_multi_lo", capitalNtd: 1_400_000, riskPct: 0.01 }, 0);

  assert.equal(item.executionSpec.verified, false);
  assert.equal(item.executionSpec.canGenerateOrderText, false);
  assert.equal(buildOrderNote(item), null);

  const copyState = getCopyPlanState(item, { isLoading: false, isStale: false });
  assert.equal(copyState.enabled, false);
  assert.ok(copyState.reason.includes("未驗證"));
});

// ============================================================
// Audit Finding 04 — Offline Stale Lock Persists Across All Filter Switches
// ============================================================

test("Audit #04: network failure persists stale state and disables Copy across ALL KPI filter switches until next scan succeeds", async () => {
  let mode = "ok";
  const ctrl = createRadarController({
    async fetcher() {
      if (mode === "fail") {
        throw new TypeError("Failed to fetch");
      }
      return makeMockJsonRes(
        200,
        makeMockPayload({
          riskPct: 0.01,
          scannedAt: mode === "recover" ? "2026-12-22T14:05:00+08:00" : "2026-12-22T14:00:00+08:00",
        })
      );
    },
  });

  // Initial load succeeds
  await ctrl.requestScan({ mode: "core", strategy: "bb_multi_lo", custom: "", capitalRaw: "1400000", riskPctPctRaw: "1.0" });
  ctrl.setActiveCid("HSF");
  assert.equal(ctrl.getSnapshot().isStale, false);
  assert.equal(ctrl.getSnapshot().lastSuccessAt, "2026-12-22 14:00:00 TPE");
  assert.equal(ctrl.getSnapshot().copyState.enabled, true);

  // Go offline -> scan fails
  mode = "fail";
  const failRes = await ctrl.requestScan({ mode: "core", strategy: "bb_multi_lo", custom: "", capitalRaw: "1400000", riskPctPctRaw: "1.0" });
  assert.equal(failRes.ok, false);
  assert.equal(ctrl.getSnapshot().isStale, true);
  assert.equal(ctrl.getSnapshot().lastSuccessAt, "2026-12-22 14:00:00 TPE");
  assert.equal(ctrl.getSnapshot().copyState.enabled, false);

  // Switch across EVERY KPI filter tile -> stale flag, lastSuccessAt, staleReason, and disabled Copy MUST persist!
  for (const f of ["HOLD", "BUY", "EXIT", "WATCH", "ALL"]) {
    const snap = ctrl.setFilter(f);
    assert.equal(snap.activeFilter, f);
    assert.equal(snap.isStale, true, `Stale flag was cleared on filter ${f}`);
    assert.equal(snap.lastSuccessAt, "2026-12-22 14:00:00 TPE");
    assert.ok(snap.staleReason && snap.staleReason.includes("Failed to fetch"));
    assert.equal(snap.copyState.enabled, false, `Copy was re-enabled on stale filter ${f}`);
  }

  // Next scan succeeds -> stale lock clears and Copy re-enables
  mode = "recover";
  const recRes = await ctrl.requestScan({ mode: "core", strategy: "bb_multi_lo", custom: "", capitalRaw: "1400000", riskPctPctRaw: "1.0" });
  assert.equal(recRes.ok, true);
  const finalSnap = ctrl.getSnapshot();
  assert.equal(finalSnap.isStale, false);
  assert.equal(finalSnap.staleReason, null);
  assert.equal(finalSnap.lastSuccessAt, "2026-12-22 14:05:00 TPE");
  assert.equal(finalSnap.copyState.enabled, true);
});

// ============================================================
// Page 4 Bonus — Duplicate Underlying Stock Risk Aggregation
// ============================================================

test("Page 4 Bonus: tagDuplicateUnderlyingGroups flags CDF + QFF (both 2330) and propagates warning to order note", () => {
  const bars = makeBars({ count: 120, basePrice: 1000, lastShock: 40 });
  const cdf = analyzeBBHysteresis(
    { cid: "CDF", stockId: "2330", name: "台積電期", sector: "半導體", kindId: "4", defaultShares: 2000, officialRegistryVerified: true },
    bars,
    { SymbolID: "CDFA7-F" },
    null,
    { strategy: "bb_multi_lo", capitalNtd: 1_400_000, riskPct: 0.05 },
    1
  );
  const qff = analyzeBBHysteresis(
    { cid: "QFF", stockId: "2330", name: "小型台積電期", sector: "自選股期", kindId: "8", defaultShares: 100, officialRegistryVerified: true },
    bars,
    { SymbolID: "QFFA7-F" },
    null,
    { strategy: "bb_multi_lo", capitalNtd: 1_400_000, riskPct: 0.05 },
    1
  );
  const hsf = analyzeBBHysteresis(
    { cid: "HSF", stockId: "2618", name: "長榮航期", sector: "航運", kindId: "4", defaultShares: 2000, officialRegistryVerified: true },
    makeBars({ count: 120, basePrice: 40, lastShock: 4 }),
    { SymbolID: "HSFA7-F" },
    null,
    { strategy: "bb_multi_lo", capitalNtd: 1_400_000, riskPct: 0.05 },
    1
  );

  const groups = tagDuplicateUnderlyingGroups([cdf, qff, hsf]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].stockId, "2330");
  assert.deepEqual(groups[0].cids, ["CDF", "QFF"]);
  assert.ok(cdf.sameUnderlyingGroup);
  assert.ok(qff.sameUnderlyingGroup);
  assert.equal(hsf.sameUnderlyingGroup, null);

  const note = buildOrderNote(qff);
  assert.ok(note.includes("同標的重複曝險提醒"));
  assert.ok(note.includes("2330"));
});
