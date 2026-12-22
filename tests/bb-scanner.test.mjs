import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeBBHysteresis,
  buildPanamaContinuous,
  computeHorizonHysteresis,
  thirdWednesdayIso,
} from "../src/scan-ssf-bb.mjs";
import { buildBBFlipPayload, buildBBSummaryPayload } from "../src/formatters-bb.mjs";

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
  // Day 1 shifted up by +5 spread (105 - 100) so close becomes 105; Day 2 stays raw market 107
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
  const bars = [];
  for (let i = 0; i < 120; i++) {
    const px = i < 119 ? 100 + (i % 3) * 0.2 : 112; // sharp breakout above +1sigma on last bar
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
