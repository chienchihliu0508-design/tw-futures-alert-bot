import {
  DEFAULT_CAPITAL_NTD,
  DEFAULT_RISK_PCT,
  computeSSFRiskPlan,
  inferSSFContractSpec,
} from "./risk-sizing.mjs";

const CORE_UNIVERSE = [
  { cid: "CDF", stockId: "2330", name: "\u53F0\u7A4D\u96FB\u671F", sector: "\u534A\u5C0E\u9AD4", kindId: "4", defaultShares: 2e3, miniHint: "\u9AD8\u50F9\u80A1\u53EF\u65BC\u4E0B\u65B9\u5207\u63DB\u5C0F\u578B\u53F0\u7A4D\u96FB\u671F (100\u80A1) \u7CBE\u6E96\u8A66\u7B97" },
  { cid: "DHF", stockId: "2317", name: "\u9D3B\u6D77\u671F", sector: "AI \u4F3A\u670D\u5668", kindId: "4", defaultShares: 2e3 },
  { cid: "CCF", stockId: "2303", name: "\u806F\u96FB\u671F", sector: "\u534A\u5C0E\u9AD4", kindId: "4", defaultShares: 2e3 },
  { cid: "DVF", stockId: "2454", name: "\u806F\u767C\u79D1\u671F", sector: "\u534A\u5C0E\u9AD4", kindId: "4", defaultShares: 2e3, miniHint: "\u9AD8\u50F9\u80A1\u53EF\u65BC\u4E0B\u65B9\u5207\u63DB\u5C0F\u578B\u806F\u767C\u79D1\u671F (100\u80A1) \u7CBE\u6E96\u8A66\u7B97" },
  { cid: "DKF", stockId: "2382", name: "\u5EE3\u9054\u671F", sector: "AI \u4F3A\u670D\u5668", kindId: "4", defaultShares: 2e3 },
  { cid: "DXF", stockId: "3231", name: "\u7DEF\u5275\u671F", sector: "AI \u4F3A\u670D\u5668", kindId: "4", defaultShares: 2e3 },
  { cid: "CYF", stockId: "2408", name: "\u5357\u4E9E\u79D1\u671F", sector: "\u8A18\u61B6\u9AD4", kindId: "4", defaultShares: 2e3 },
  { cid: "FZF", stockId: "2344", name: "\u83EF\u90A6\u96FB\u671F", sector: "\u8A18\u61B6\u9AD4", kindId: "4", defaultShares: 2e3 },
  { cid: "LXF", stockId: "2327", name: "\u570B\u5DE8\u671F", sector: "\u88AB\u52D5\u5143\u4EF6", kindId: "4", defaultShares: 2e3, miniHint: "\u9AD8\u50F9\u80A1\u53EF\u65BC\u4E0B\u65B9\u5207\u63DB\u5C0F\u578B\u671F (100\u80A1) \u7CBE\u6E96\u8A66\u7B97" },
  { cid: "FRF", stockId: "2308", name: "\u53F0\u9054\u96FB\u671F", sector: "\u96FB\u6E90\uFF0FAI", kindId: "4", defaultShares: 2e3, miniHint: "\u9AD8\u50F9\u80A1\u53EF\u65BC\u4E0B\u65B9\u5207\u63DB\u5C0F\u578B\u53F0\u9054\u96FB\u671F (100\u80A1) \u7CBE\u6E96\u8A66\u7B97" },
  { cid: "CKF", stockId: "2882", name: "\u570B\u6CF0\u91D1\u671F", sector: "\u91D1\u878D", kindId: "4", defaultShares: 2e3 },
  { cid: "CZF", stockId: "2603", name: "\u9577\u69AE\u671F", sector: "\u822A\u904B", kindId: "4", defaultShares: 2e3 },
  { cid: "HSF", stockId: "2618", name: "\u9577\u69AE\u822A\u671F", sector: "\u822A\u904B", kindId: "4", defaultShares: 2e3 },
  { cid: "CAF", stockId: "1303", name: "\u5357\u4E9E\u671F", sector: "\u50B3\u7522\u96FB\u5B50", kindId: "4", defaultShares: 2e3 },
  { cid: "NYF", stockId: "0050", name: "\u53F0\u706350 ETF\u671F", sector: "\u5927\u76E4 ETF", kindId: "5", defaultShares: 1e4 }
];
const CORE_BY_CID = new Map(CORE_UNIVERSE.map((d) => [d.cid, d]));
const PRESETS = {
  v4_freq: {
    id: "v4_freq",
    name: "V4 \u65E5K \u7CBE\u9078\u591A\u7A7A (2.5\xD7ATR / 1.0\xD7\u91CF / EMA50 \xB7 5\u5E74\u9023\u6B63)",
    compLen: 6,
    compAtrMult: 2.5,
    volMult: 1,
    closeStrMin: 0.65,
    ampMaxMult: 1.5,
    stopAtrMult: 1.2,
    direction: "both"
  },
  v4_strict: {
    id: "v4_strict",
    name: "V4 \u65E5K \u56B4\u9078\u591A\u7A7A (2.2\xD7ATR / 1.1\xD7\u91CF / EMA50)",
    compLen: 6,
    compAtrMult: 2.2,
    volMult: 1.1,
    closeStrMin: 0.65,
    ampMaxMult: 1.5,
    stopAtrMult: 1.2,
    direction: "both"
  },
  v4_long: {
    id: "v4_long",
    name: "V4 \u65E5K \u9806\u52E2\u7D14\u505A\u591A (2.5\xD7ATR / 1.0\xD7\u91CF / \u50C5\u591A\u982D)",
    compLen: 6,
    compAtrMult: 2.5,
    volMult: 1,
    closeStrMin: 0.65,
    ampMaxMult: 1.5,
    stopAtrMult: 1.2,
    direction: "long"
  }
};
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const histCache = /* @__PURE__ */ new Map();
const HIST_TTL_MS = 60 * 60 * 1e3;
function pad2(n) {
  return n < 10 ? `0${n}` : `${n}`;
}
function taipeiNow() {
  const d = new Date(Date.now() + 8 * 3600 * 1e3);
  const yr = d.getUTCFullYear();
  const mo = d.getUTCMonth() + 1;
  const da = d.getUTCDate();
  const hr = d.getUTCHours();
  const mi = d.getUTCMinutes();
  const wd = d.getUTCDay();
  const hm = hr * 100 + mi;
  const isDayOpen = wd >= 1 && wd <= 5 && hm >= 845 && hm <= 1345;
  const isPreCloseWindow = wd >= 1 && wd <= 5 && hm >= 1315 && hm <= 1345;
  return {
    iso: `${yr}-${pad2(mo)}-${pad2(da)}T${pad2(hr)}:${pad2(mi)}:00+08:00`,
    dateStr: `${yr}-${pad2(mo)}-${pad2(da)}`,
    hm,
    weekday: wd,
    isDayOpen,
    isPreCloseWindow
  };
}
function parseNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}
function round2(v) {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}
function cleanContractName(raw) {
  return String(raw || "").replace(/\d{3,4}$/, "").replace(/期貨$/, "\u671F").trim();
}
function inferShares(name, kindId, cid) {
  return inferSSFContractSpec({
    cid,
    name,
    kindId,
    coreSpec: CORE_BY_CID.get(cid) || null,
  }).shares;
}
async function fetchWithRetry(url, init, retries = 1) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(1e4) });
      if (res.ok || i === retries) return res;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 250 * (i + 1)));
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}
async function fetchTaifexLiveSSFMap() {
  const fetchKind = async (kindId) => {
    const res = await fetchWithRetry("https://mis.taifex.com.tw/futures/api/getQuoteList", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": UA },
      body: JSON.stringify({
        MarketType: "0",
        SymbolType: "F",
        KindID: kindId,
        CID: "",
        ExpireMonth: "",
        RowSize: "\u5168\u90E8",
        PageNo: "",
        SortColumn: "",
        AscDesc: "A"
      })
    });
    if (!res.ok) return [];
    const json = await res.json();
    return (json?.RtData?.QuoteList ?? []).map((q) => ({ ...q, _kindId: kindId }));
  };
  const [list4, list5, list8] = await Promise.all([fetchKind("4"), fetchKind("5"), fetchKind("8")]);
  const all = [...list4, ...list5, ...list8];
  const spotByCid = /* @__PURE__ */ new Map();
  const frontByCid = /* @__PURE__ */ new Map();
  const cidsByStockId = /* @__PURE__ */ new Map();
  for (const q of all) {
    const sid = String(q.SymbolID || "");
    if (sid.endsWith("-S") || sid.endsWith("-E")) {
      const cid2 = sid.slice(0, 3);
      spotByCid.set(cid2, q);
      continue;
    }
    if (!sid.endsWith("-F") || sid.length < 7) continue;
    const cid = sid.slice(0, 3);
    const vol = parseNum(q.CTotalVolume) || 0;
    const prev = frontByCid.get(cid);
    if (!prev || vol > (parseNum(prev.CTotalVolume) || 0)) {
      frontByCid.set(cid, q);
    }
  }
  const directory = [];
  for (const [cid, q] of frontByCid.entries()) {
    const stockId = String(q.SpotID || "").trim();
    const vol = Math.round(parseNum(q.CTotalVolume) || 0);
    const kindId = q._kindId === "5" ? "5" : q._kindId === "8" ? "8" : "4";
    const name = CORE_BY_CID.get(cid)?.name || cleanContractName(q.DispCName || cid);
    const spec = inferSSFContractSpec({
      cid,
      name,
      kindId,
      coreSpec: CORE_BY_CID.get(cid) || null,
    });
    directory.push({
      cid,
      stockId,
      name,
      vol,
      kindId,
      defaultShares: spec.shares,
      contractType: spec.contractType,
      officialRegistryVerified: spec.officialRegistryVerified,
      registryVerified: spec.registryVerified,
    });
  }
  directory.sort((a, b) => b.vol - a.vol);
  for (const d of directory) {
    if (!d.stockId) continue;
    const arr = cidsByStockId.get(d.stockId) ?? [];
    if (!arr.includes(d.cid)) arr.push(d.cid);
    cidsByStockId.set(d.stockId, arr);
  }
  return { spotByCid, frontByCid, cidsByStockId, directory };
}
function applyPanamaRolloverAdjustment(dateContractMap) {
  const dates = Array.from(dateContractMap.keys()).sort((a, b) => a.localeCompare(b));
  const bars = [];
  let prevContract = null;
  let prevDominant = null;
  let rolloverCount = 0;

  for (const dt of dates) {
    const cmap = dateContractMap.get(dt);
    if (!cmap || cmap.size === 0) continue;
    let bestC = null;
    let bestBar = null;
    for (const [cdate, bar] of cmap.entries()) {
      if (!bestBar || bar.volume > bestBar.volume || (bar.volume === bestBar.volume && cdate.localeCompare(bestC) < 0)) {
        bestC = cdate;
        bestBar = bar;
      }
    }
    if (!bestBar) continue;

    if (prevContract && bestC !== prevContract && prevDominant) {
      const prevDayMap = dateContractMap.get(prevDominant.date);
      const prevSameDayNew = prevDayMap?.get(bestC);
      let gap = null;
      if (prevSameDayNew && Number.isFinite(prevSameDayNew.close) && prevSameDayNew.close > 0) {
        gap = prevSameDayNew.close - prevDominant.close;
      } else if (Number.isFinite(bestBar.open) && prevDominant.close > 0) {
        const cand = bestBar.open - prevDominant.close;
        if (Math.abs(cand) / prevDominant.close < 0.25) gap = cand;
      }
      if (gap !== null && Math.abs(gap) > 0 && Math.abs(gap) / prevDominant.close < 0.25) {
        for (const b of bars) {
          b.open += gap;
          b.high += gap;
          b.low += gap;
          b.close += gap;
        }
        rolloverCount += 1;
      }
    }

    bars.push({
      date: dt,
      contractDate: bestC,
      open: bestBar.open,
      high: bestBar.high,
      low: bestBar.low,
      close: bestBar.close,
      volume: bestBar.volume,
    });
    prevContract = bestC;
    prevDominant = { date: dt, close: bestBar.close };
  }
  return { bars, rolloverCount };
}
async function fetchFinMindDaily(cid) {
  const cached = histCache.get(cid);
  if (cached && Date.now() - cached.ts < HIST_TTL_MS) {
    return cached.bars;
  }
  const startDt = new Date(Date.now() - 185 * 86400 * 1e3);
  const startStr = `${startDt.getUTCFullYear()}-${pad2(startDt.getUTCMonth() + 1)}-${pad2(startDt.getUTCDate())}`;
  const url = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanFuturesDaily&data_id=${encodeURIComponent(cid)}&start_date=${startStr}`;
  const res = await fetchWithRetry(url, { headers: { "User-Agent": UA } }, 1);
  if (!res.ok) throw new Error(`FinMind ${cid} HTTP ${res.status}`);
  const json = await res.json();
  if (json?.status !== 200 || !Array.isArray(json?.data)) {
    throw new Error(`FinMind ${cid}: ${json?.msg || "empty"}`);
  }
  const dateContractMap = /* @__PURE__ */ new Map();
  for (const row of json.data) {
    if (row.trading_session !== "position") continue;
    const cdate = String(row.contract_date || "");
    if (!/^\d{6}$/.test(cdate)) continue;
    const o = parseNum(row.open);
    const h = parseNum(row.max);
    const l = parseNum(row.min);
    const c = parseNum(row.close);
    const v = parseNum(row.volume) || 0;
    if (!Number.isFinite(o) || !Number.isFinite(c) || o <= 0 || c <= 0) continue;
    const dt = String(row.date);
    let cmap = dateContractMap.get(dt);
    if (!cmap) {
      cmap = /* @__PURE__ */ new Map();
      dateContractMap.set(dt, cmap);
    }
    cmap.set(cdate, { date: dt, contractDate: cdate, open: o, high: h, low: l, close: c, volume: v });
  }
  const { bars, rolloverCount } = applyPanamaRolloverAdjustment(dateContractMap);
  Object.defineProperty(bars, "rolloverCount", {
    value: rolloverCount,
    enumerable: false,
    configurable: true,
  });
  if (bars.length > 0) {
    histCache.set(cid, { ts: Date.now(), bars });
  }
  return bars;
}
function mergeLiveTodayBar(bars, liveQ) {
  if (!liveQ) return bars;
  const cDateRaw = String(liveQ.CDate || "");
  if (!/^\d{8}$/.test(cDateRaw)) return bars;
  const liveDate = `${cDateRaw.slice(0, 4)}-${cDateRaw.slice(4, 6)}-${cDateRaw.slice(6, 8)}`;
  const o = parseNum(liveQ.COpenPrice);
  const h = parseNum(liveQ.CHighPrice);
  const l = parseNum(liveQ.CLowPrice);
  const c = parseNum(liveQ.CLastPrice);
  const v = Math.max(0, parseNum(liveQ.CTotalVolume) || 0);
  if (!Number.isFinite(o) || !Number.isFinite(c) || o <= 0 || c <= 0) return bars;
  const out = bars.slice();
  const last = out[out.length - 1];
  if (!last || liveDate > last.date) {
    out.push({ date: liveDate, open: o, high: h || Math.max(o, c), low: l || Math.min(o, c), close: c, volume: v, isLiveToday: true });
  } else if (liveDate === last.date) {
    out[out.length - 1] = { date: liveDate, open: o, high: h || Math.max(o, c), low: l || Math.min(o, c), close: c, volume: v, isLiveToday: true };
  }
  return out;
}
function analyzeSSF(def, bars, liveQ, spotQ, preset, riskOpts = {}, rolloverCount = 0) {
  const n = bars.length;
  const atr14 = new Array(n).fill(NaN);
  const atrSma40 = new Array(n).fill(NaN);
  const volSma20 = new Array(n).fill(NaN);
  const ema13 = new Array(n).fill(NaN);
  const ema50 = new Array(n).fill(NaN);
  const hh6 = new Array(n).fill(NaN);
  const ll6 = new Array(n).fill(NaN);
  const prev2Low = new Array(n).fill(NaN);
  const prev2High = new Array(n).fill(NaN);
  const aAtr = 1 / 14;
  const a13 = 2 / 14;
  const a50 = 2 / 51;
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const prevC = i > 0 ? bars[i - 1].close : b.close;
    const tr = Math.max(b.high - b.low, Math.abs(b.high - prevC), Math.abs(b.low - prevC));
    atr14[i] = i === 0 ? tr : aAtr * tr + (1 - aAtr) * atr14[i - 1];
    ema13[i] = i === 0 ? b.close : a13 * b.close + (1 - a13) * ema13[i - 1];
    ema50[i] = i === 0 ? b.close : a50 * b.close + (1 - a50) * ema50[i - 1];
    if (i >= 19) {
      const win = Math.min(40, i + 1);
      let sa = 0;
      for (let k = i - win + 1; k <= i; k++) sa += atr14[k];
      atrSma40[i] = sa / win;
      let sv = 0;
      for (let k = i - 19; k <= i; k++) sv += bars[k].volume;
      volSma20[i] = sv / 20;
    }
    if (i >= preset.compLen) {
      let hi = -Infinity;
      let lo = Infinity;
      for (let k = i - preset.compLen; k < i; k++) {
        if (bars[k].high > hi) hi = bars[k].high;
        if (bars[k].low < lo) lo = bars[k].low;
      }
      hh6[i] = hi;
      ll6[i] = lo;
    }
    if (i >= 2) {
      prev2Low[i] = Math.min(bars[i - 1].low, bars[i - 2].low);
      prev2High[i] = Math.max(bars[i - 1].high, bars[i - 2].high);
    }
  }
  const evalIdx = (i) => {
    const b = bars[i];
    const atr = atr14[i];
    const atrMa = atrSma40[i];
    const volMa = volSma20[i];
    const e13 = ema13[i];
    const e50 = ema50[i];
    const hh = hh6[i];
    const ll = ll6[i];
    const boxRange = Number.isFinite(hh) && Number.isFinite(ll) ? hh - ll : NaN;
    const compRatio = Number.isFinite(boxRange) && atr > 0 ? boxRange / atr : NaN;
    const barRange = b.high - b.low;
    const ampRatio = atr > 0 ? barRange / atr : NaN;
    const strLong = barRange > 0 ? (b.close - b.low) / barRange : 0;
    const strShort = barRange > 0 ? (b.high - b.close) / barRange : 0;
    const volRatio = volMa > 0 ? b.volume / volMa : NaN;
    const compBoxOk = Number.isFinite(compRatio) && compRatio <= preset.compAtrMult;
    const atrBelowMaOk = Number.isFinite(atrMa) && atr < atrMa;
    const isCompressed = compBoxOk && atrBelowMaOk;
    const trendDir = b.close >= e50 ? "long" : "short";
    const breakoutLong = Number.isFinite(hh) && b.close > hh;
    const breakoutShort = Number.isFinite(ll) && b.close < ll;
    const dirLongAllowed = b.close > e50;
    const dirShortAllowed = preset.direction === "both" && b.close < e50;
    const volOk = !Number.isFinite(volMa) || volMa === 0 ? true : b.volume >= preset.volMult * volMa;
    const rangeOk = Number.isFinite(ampRatio) && ampRatio <= preset.ampMaxMult;
    const longSignal = isCompressed && breakoutLong && dirLongAllowed && strLong >= preset.closeStrMin && volOk && rangeOk;
    const shortSignal = isCompressed && breakoutShort && dirShortAllowed && strShort >= preset.closeStrMin && volOk && rangeOk;
    const activeDir = longSignal ? "long" : shortSignal ? "short" : breakoutLong ? "long" : breakoutShort && preset.direction === "both" ? "short" : trendDir;
    const candStop = activeDir === "long" ? Math.max(Number.isFinite(ll) ? ll : b.low, b.close - preset.stopAtrMult * atr) : Math.min(Number.isFinite(hh) ? hh : b.high, b.close + preset.stopAtrMult * atr);
    const stopDist = Math.max(0.01, Math.abs(b.close - candStop));
    const stopPct = stopDist / b.close * 100;
    const beOffset = Math.max(0.05, Number((b.close * 1e-3).toFixed(2)));
    return {
      bar: b,
      indicators: {
        atr14: round2(atr),
        atrSma40: round2(atrMa),
        ema13: round2(e13),
        ema50: round2(e50),
        ema50DiffPct: e50 > 0 ? round2((b.close - e50) / e50 * 100) : null,
        volSma20: Math.round(volMa || 0),
        hh6: round2(hh),
        ll6: round2(ll),
        compRatio: round2(compRatio),
        ampRatio: round2(ampRatio),
        volRatio: round2(volRatio),
        strLong: round2(strLong),
        strShort: round2(strShort)
      },
      flags: { isCompressed, trendDir, breakoutLong, breakoutShort, dirLongAllowed, dirShortAllowed, volOk, rangeOk, longSignal, shortSignal },
      tradePlan: {
        direction: activeDir,
        entryPrice: round2(b.close),
        stopPrice: round2(candStop),
        stopDist: round2(stopDist),
        stopPct: round2(stopPct),
        beTriggerPrice: round2(activeDir === "long" ? b.close + 1.5 * stopDist : b.close - 1.5 * stopDist),
        beStopPrice: round2(activeDir === "long" ? b.close + beOffset : b.close - beOffset),
        target3RPrice: round2(activeDir === "long" ? b.close + 3 * stopDist : b.close - 3 * stopDist),
        chandelierPrice: round2(activeDir === "long" ? b.high - 2 * atr : b.low + 2 * atr),
        ema13Exit: round2(e13),
        lock3RPrice: round2(activeDir === "long" ? prev2Low[i] : prev2High[i])
      }
    };
  };
  const signalMap = /* @__PURE__ */ new Map();
  const recentSignals = [];
  const scanStart = Math.max(25, n - 30);
  for (let i = scanStart; i < n; i++) {
    const ev = evalIdx(i);
    if (ev.flags.longSignal || ev.flags.shortSignal) {
      const dir = ev.flags.longSignal ? "long" : "short";
      signalMap.set(i, dir);
      const latestPx = bars[n - 1].close;
      const sincePct = dir === "long" ? (latestPx - ev.bar.close) / ev.bar.close * 100 : (ev.bar.close - latestPx) / ev.bar.close * 100;
      const sinceR = ev.tradePlan.stopDist ? (dir === "long" ? latestPx - ev.bar.close : ev.bar.close - latestPx) / ev.tradePlan.stopDist : 0;
      recentSignals.push({
        date: ev.bar.date,
        cid: def.cid,
        stockId: def.stockId,
        name: def.name,
        sector: def.sector,
        dir,
        entry: ev.tradePlan.entryPrice,
        stop: ev.tradePlan.stopPrice,
        stopPct: ev.tradePlan.stopPct,
        target3R: ev.tradePlan.target3RPrice,
        latestPrice: round2(latestPx),
        sincePct: round2(sincePct),
        sinceR: round2(sinceR)
      });
    }
  }
  const latest = evalIdx(n - 1);
  const prevBar = n >= 2 ? bars[n - 2] : latest.bar;
  const lastPrice = latest.bar.close;
  const refPrice = parseNum(liveQ?.CRefPrice) || prevBar.close;
  const diff = round2(lastPrice - refPrice) ?? 0;
  const diffRate = refPrice > 0 ? round2(diff / refPrice * 100) ?? 0 : 0;
  const spotPrice = parseNum(spotQ?.CLastPrice);
  const bid1 = parseNum(liveQ?.CBidPrice1);
  const ask1 = parseNum(liveQ?.CAskPrice1);
  const spreadPct = bid1 > 0 && ask1 > 0 && ask1 >= bid1 && lastPrice > 0 ? round2((ask1 - bid1) / lastPrice * 100) : null;
  const avgVol20 = latest.indicators.volSma20;
  const liquidityWarn = avgVol20 < 300 || spreadPct !== null && spreadPct > 0.5;
  const gates = [
    {
      id: "compression",
      title: "6 \u65E5\u6CE2\u52D5\u58D3\u7E2E + \u4F4E\u71B5 ATR",
      rule: `6\u65E5\u5340\u9593 \u2264 ${preset.compAtrMult}\xD7ATR \u4E14 ATR < MA40`,
      actual: `${latest.indicators.compRatio ?? "\u2014"}\xD7ATR \uFF5C ATR ${latest.indicators.atr14 ?? "\u2014"} vs ${latest.indicators.atrSma40 ?? "\u2014"}`,
      passed: latest.flags.isCompressed
    },
    {
      id: "trend",
      title: preset.direction === "long" ? "EMA(50) \u591A\u982D\u9806\u52E2" : "EMA(50) \u9806\u52E2\u65B9\u5411",
      rule: preset.direction === "long" ? "\u50C5\u65BC\u6536\u76E4 > EMA50 \u505A\u591A" : "\u6536\u76E4 > EMA50 \u505A\u591A\uFF1B< EMA50 \u505A\u7A7A",
      actual: `${lastPrice} ${lastPrice >= (latest.indicators.ema50 ?? 0) ? ">" : "<"} EMA50 (${latest.indicators.ema50 ?? "\u2014"}) \u2192 \u504F${latest.flags.trendDir === "long" ? "\u591A" : "\u7A7A"}`,
      passed: latest.tradePlan.direction === "long" ? latest.flags.dirLongAllowed : latest.flags.dirShortAllowed
    },
    {
      id: "breakout",
      title: "\u9996\u6B21\u8D77\u7206 + \u6536\u76E4\u5F37\u5EA6",
      rule: `\u7A81\u7834 6 \u65E5\u7BB1\u9AD4\u4E14\u5F37\u5EA6 \u2265 ${preset.closeStrMin}`,
      actual: latest.flags.breakoutLong ? `\u7A81\u7834\u7BB1\u9802 ${latest.indicators.hh6} \uFF5C \u5F37\u5EA6 ${latest.indicators.strLong}` : latest.flags.breakoutShort ? `\u8DCC\u7834\u7BB1\u5E95 ${latest.indicators.ll6} \uFF5C \u5F37\u5EA6 ${latest.indicators.strShort}` : `\u7BB1\u9AD4\u5167 [${latest.indicators.ll6 ?? "\u2014"} ~ ${latest.indicators.hh6 ?? "\u2014"}]`,
      passed: latest.flags.breakoutLong && (latest.indicators.strLong ?? 0) >= preset.closeStrMin || preset.direction === "both" && latest.flags.breakoutShort && (latest.indicators.strShort ?? 0) >= preset.closeStrMin
    },
    {
      id: "volume",
      title: "\u91CF\u80FD\u78BA\u8A8D",
      rule: `\u65E5\u6210\u4EA4\u91CF \u2265 ${preset.volMult}\xD7 20\u65E5\u5747\u91CF`,
      actual: `${latest.indicators.volRatio ?? "\u2014"}\xD7 (${Math.round(latest.bar.volume).toLocaleString()} / \u5747 ${avgVol20.toLocaleString()})`,
      passed: latest.flags.volOk
    },
    {
      id: "amplitude",
      title: "\u55AE\u65E5\u632F\u5E45\u4E0D\u8FFD\u9AD8",
      rule: `\u55AE\u65E5\u632F\u5E45 \u2264 ${preset.ampMaxMult}\xD7 ATR(14)`,
      actual: `${latest.indicators.ampRatio ?? "\u2014"}\xD7ATR (${round2(latest.bar.high - latest.bar.low)} \u5143)`,
      passed: latest.flags.rangeOk
    }
  ];
  const passedCount = gates.filter((g) => g.passed).length;
  let verdict = "PASS";
  let priority = 3;
  if (latest.flags.longSignal) {
    verdict = "LONG_SIGNAL";
    priority = 0;
  } else if (latest.flags.shortSignal) {
    verdict = "SHORT_SIGNAL";
    priority = 0;
  } else if (latest.flags.isCompressed) {
    verdict = "COMPRESSED_WATCH";
    priority = 1;
  } else if (passedCount >= 4) {
    priority = 2;
  }
  const sliceStart = Math.max(0, n - 75);
  const chartBars = [];
  for (let i = sliceStart; i < n; i++) {
    const b = bars[i];
    chartBars.push({
      date: b.date,
      open: round2(b.open),
      high: round2(b.high),
      low: round2(b.low),
      close: round2(b.close),
      volume: Math.round(b.volume),
      ema13: round2(ema13[i]),
      ema50: round2(ema50[i]),
      atr14: round2(atr14[i]),
      hh6: round2(hh6[i]),
      ll6: round2(ll6[i]),
      signal: signalMap.get(i) ?? null
    });
  }
  const spec = inferSSFContractSpec({
    cid: def.cid,
    name: def.name,
    kindId: def.kindId,
    coreSpec: CORE_BY_CID.get(def.cid) || null,
  });
  const resolvedVerified =
    def.officialRegistryVerified === false || def.registryVerified === false
      ? false
      : def.officialRegistryVerified ?? def.registryVerified ?? spec.officialRegistryVerified;
  const resolvedShares = resolvedVerified ? (def.defaultShares ?? spec.shares) : null;
  const riskPlan = computeSSFRiskPlan({
    entryPrice: latest.tradePlan.entryPrice,
    stopDist: latest.tradePlan.stopDist,
    shares: resolvedShares,
    spreadPct,
    officialRegistryVerified: resolvedVerified,
    registryVerified: resolvedVerified,
    ...riskOpts,
  });
  return {
    cid: def.cid,
    contractCode: liveQ?.SymbolID ?? def.cid,
    stockId: def.stockId,
    name: def.name,
    sector: def.sector,
    contractType: def.contractType || spec.contractType,
    defaultShares: resolvedShares,
    officialRegistryVerified: resolvedVerified,
    registryVerified: resolvedVerified,
    riskPlan,
    rolloverCount,
    miniHint: def.miniHint ?? null,
    isCustom: Boolean(def.isCustom),
    dynamicRank: def.isDynamicRank ?? null,
    lastDate: latest.bar.date,
    isLiveToday: Boolean(latest.bar.isLiveToday),
    lastPrice: round2(lastPrice),
    diff,
    diffRate,
    spotPrice: Number.isFinite(spotPrice) ? round2(spotPrice) : null,
    basis: Number.isFinite(spotPrice) ? round2(lastPrice - spotPrice) : null,
    volume: Math.round(latest.bar.volume),
    avgVol20,
    spreadPct,
    liquidityWarn,
    openInterest: parseNum(liveQ?.OpenInterest) || null,
    verdict,
    priority,
    passedCount,
    totalGates: gates.length,
    gates,
    indicators: latest.indicators,
    tradePlan: latest.tradePlan,
    recentSignals,
    chartBars,
    warmupBars: n
  };
}
async function runSSFScan(opts = {}) {
  const presetKey = (opts.presetKey || "v4_freq").toLowerCase();
  const preset = PRESETS[presetKey] ?? PRESETS.v4_freq;
  const rawMode = (opts.mode || "dynamic").toLowerCase();
  const mode = rawMode === "custom_only" ? "custom_only" : rawMode === "core" ? "core" : "dynamic";
  const rawCustom = opts.rawCustom || "";
  const envCap = Number(globalThis.process?.env?.ACCOUNT_CAPITAL_NTD);
  const envRisk = Number(globalThis.process?.env?.RISK_PER_TRADE_PCT);
  const riskOpts = {
    capitalNtd: Number.isFinite(Number(opts.capitalNtd)) && Number(opts.capitalNtd) > 0
      ? Number(opts.capitalNtd)
      : Number.isFinite(envCap) && envCap > 0
        ? envCap
        : DEFAULT_CAPITAL_NTD,
    riskPct: Number.isFinite(Number(opts.riskPct)) && Number(opts.riskPct) > 0
      ? Number(opts.riskPct)
      : Number.isFinite(envRisk) && envRisk > 0
        ? envRisk
        : DEFAULT_RISK_PCT,
  };
  const clock = taipeiNow();
  const { spotByCid, frontByCid, cidsByStockId, directory } = await fetchTaifexLiveSSFMap();
  const targetMap = /* @__PURE__ */ new Map();
  const unresolvedCustom = [];
  if (mode === "dynamic") {
    let rank = 0;
    for (const d of directory) {
      if (d.vol <= 0 && targetMap.size >= 15) break;
      if (targetMap.size >= 25) break;
      rank += 1;
      const core = CORE_BY_CID.get(d.cid);
      const spec = inferSSFContractSpec({ cid: d.cid, name: d.name, kindId: d.kindId, coreSpec: core || null });
      targetMap.set(d.cid, {
        cid: d.cid,
        stockId: d.stockId || core?.stockId || "",
        name: core?.name || d.name,
        sector: core?.sector || (d.kindId === "5" ? "ETF \u671F\u8CA8" : d.kindId === "8" ? "\u5C0F\u578B\u80A1\u671F" : "\u71B1\u9580\u80A1\u671F"),
        kindId: d.kindId,
        contractType: spec.contractType,
        defaultShares: spec.shares,
        officialRegistryVerified: spec.officialRegistryVerified,
        registryVerified: spec.registryVerified,
        miniHint: core?.miniHint,
        isDynamicRank: rank
      });
    }
    if (targetMap.size < 15) {
      for (const c of CORE_UNIVERSE) {
        if (!targetMap.has(c.cid)) targetMap.set(c.cid, { ...c, officialRegistryVerified: true, registryVerified: true });
      }
    }
  } else if (mode === "core") {
    for (const c of CORE_UNIVERSE) {
      targetMap.set(c.cid, { ...c, officialRegistryVerified: true, registryVerified: true });
    }
  }
  const normZh = (s) =>
    String(s || "")
      .trim()
      .toUpperCase()
      .replace(/臺/g, "台")
      .replace(/(?:個股|股票)?期貨?$/u, "")
      .replace(/\s+/g, "");

  const customTokens = Array.from(
    new Set(
      rawCustom
        .split(/[\s,，;、]+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 1 && t.length <= 20)
    )
  ).slice(0, 10);
  const resolvedCustomCids = [];
  for (const rawTok of customTokens) {
    const tok = rawTok.toUpperCase();
    let matchedCid = null;
    if (frontByCid.has(tok)) {
      matchedCid = tok;
    } else if (cidsByStockId.has(tok)) {
      matchedCid = cidsByStockId.get(tok)[0];
    } else if (tok.length === 2 && frontByCid.has(`${tok}F`)) {
      matchedCid = `${tok}F`;
    } else {
      // Match by Chinese / ETF / mini contract name across all TAIFEX listed contracts
      const qNorm = normZh(rawTok);
      if (qNorm.length >= 2) {
        let exact = null;
        let prefix = null;
        let substr = null;
        for (const d of directory) {
          const core = CORE_BY_CID.get(d.cid);
          const candidates = [normZh(d.name), core ? normZh(core.name) : ""].filter(Boolean);
          for (const cname of candidates) {
            if (!exact && cname === qNorm) exact = d.cid;
            else if (!prefix && cname.startsWith(qNorm)) prefix = d.cid;
            else if (!substr && cname.includes(qNorm)) substr = d.cid;
          }
          if (exact) break;
        }
        matchedCid = exact || prefix || substr;
      }
    }
    if (!matchedCid) {
      unresolvedCustom.push(rawTok);
      continue;
    }
    resolvedCustomCids.push(matchedCid);
    const existing = targetMap.get(matchedCid);
    if (existing) {
      existing.isCustom = true;
    } else {
      const q = frontByCid.get(matchedCid);
      const kindId = q?._kindId === "5" ? "5" : q?._kindId === "8" ? "8" : "4";
      const core = CORE_BY_CID.get(matchedCid);
      const name = core?.name || cleanContractName(q?.DispCName || matchedCid);
      const spec = inferSSFContractSpec({ cid: matchedCid, name, kindId, coreSpec: core || null });
      targetMap.set(matchedCid, {
        cid: matchedCid,
        stockId: String(q?.SpotID || core?.stockId || ""),
        name,
        sector: core?.sector || (kindId === "5" ? "\u81EA\u9078 ETF\u671F" : kindId === "8" ? "\u81EA\u9078\u5C0F\u578B\u80A1\u671F" : "\u81EA\u9078\u80A1\u671F"),
        kindId,
        contractType: spec.contractType,
        defaultShares: spec.shares,
        officialRegistryVerified: spec.officialRegistryVerified,
        registryVerified: spec.registryVerified,
        miniHint: core?.miniHint,
        isCustom: true
      });
    }
  }
  const targets = Array.from(targetMap.values());
  const items = [];
  const errors = [];
  for (let i = 0; i < targets.length; i += 6) {
    const batch = targets.slice(i, i + 6);
    const batchRes = await Promise.all(
      batch.map(async (def) => {
        try {
          const hist = await fetchFinMindDaily(def.cid);
          if (hist.length < 30) {
            errors.push(`${def.name}(${def.cid}): \u6B77\u53F2\u65E5K\u4E0D\u8DB3 (${hist.length}\u65E5)`);
            return null;
          }
          const rolloverCount = hist.rolloverCount ?? 0;
          const liveQ = frontByCid.get(def.cid);
          const spotQ = spotByCid.get(def.cid);
          const merged = mergeLiveTodayBar(hist, liveQ);
          return analyzeSSF(def, merged, liveQ, spotQ, preset, riskOpts, rolloverCount);
        } catch (e) {
          errors.push(`${def.name}(${def.cid}): ${e?.message || "fetch error"}`);
          return null;
        }
      })
    );
    for (const item of batchRes) {
      if (item) items.push(item);
    }
  }
  items.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (b.passedCount !== a.passedCount) return b.passedCount - a.passedCount;
    if (a.isCustom !== b.isCustom) return a.isCustom ? -1 : 1;
    return (b.volume || 0) - (a.volume || 0);
  });
  const allRecentSignals = items.flatMap((it) => it.recentSignals).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 35);
  const counts = {
    total: items.length,
    totalListedTaifex: directory.length,
    triggeredLong: items.filter((i) => i.verdict === "LONG_SIGNAL").length,
    triggeredShort: items.filter((i) => i.verdict === "SHORT_SIGNAL").length,
    compressedWatch: items.filter((i) => i.verdict === "COMPRESSED_WATCH").length,
    pass: items.filter((i) => i.verdict === "PASS").length,
    customCount: items.filter((i) => i.isCustom).length,
    riskLockedCount: items.filter((i) => i.riskPlan?.riskLocked).length
  };
  const catalog = directory.map((d) => ({
    cid: d.cid,
    stockId: d.stockId,
    name: d.name,
    vol: d.vol,
    kindId: d.kindId
  }));
  return {
    ok: true,
    scannedAt: clock.iso,
    clock,
    mode,
    preset,
    counts,
    resolvedCustomCids,
    unresolvedCustom,
    items,
    recentBasketSignals: allRecentSignals,
    catalog,
    errors
  };
}
var stdin_default = async (req, _context) => {
  try {
    const url = new URL(req.url);
    const data = await runSSFScan({
      presetKey: url.searchParams.get("preset") || "v4_freq",
      mode: url.searchParams.get("mode") || "dynamic",
      rawCustom: url.searchParams.get("custom") || ""
    });
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store, max-age=0"
      }
    });
  } catch (err) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: err?.message || "\u6383\u63CF\u500B\u80A1\u671F\u8CA8\u5931\u6557\uFF0C\u8ACB\u7A0D\u5F8C\u91CD\u8A66",
        scannedAt: taipeiNow().iso
      }),
      {
        status: 502,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store"
        }
      }
    );
  }
};
const config = {
  path: "/api/scan-ssf",
  method: ["GET"]
};
export {
  analyzeSSF,
  applyPanamaRolloverAdjustment,
  config,
  stdin_default as default,
  inferSSFContractSpec,
  runSSFScan
};
