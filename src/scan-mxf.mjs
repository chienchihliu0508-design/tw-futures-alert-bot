import {
  DEFAULT_CAPITAL_NTD,
  DEFAULT_RISK_PCT,
  computeMXFRiskPlan,
} from "./risk-sizing.mjs";

const PRESETS = {
  v4: {
    id: "v4",
    name: "V4 \u5BE6\u6230\u7A69\u5065\u7248 (2.2\xD7ATR / 1.1\xD7\u91CF / EMA50)",
    compLen: 6,
    compAtrMult: 2.2,
    volMult: 1.1,
    closeStrMin: 0.65,
    ampMaxMult: 1.5,
    stopAtrMult: 1.2,
    useEma50: true
  },
  v3: {
    id: "v3",
    name: "V3 \u9806\u52E2\u5347\u7D1A\u7248 (1.8\xD7ATR / 1.3\xD7\u91CF / EMA50)",
    compLen: 6,
    compAtrMult: 1.8,
    volMult: 1.3,
    closeStrMin: 0.65,
    ampMaxMult: 1.5,
    stopAtrMult: 1.2,
    useEma50: true
  },
  v2: {
    id: "v2",
    name: "V2 \u539F\u7248\u52D5\u614B\u505C\u640D (1.8\xD7ATR / 1.3\xD7\u91CF / \u7121\u8DA8\u52E2\u6FFE\u7DB2)",
    compLen: 6,
    compAtrMult: 1.8,
    volMult: 1.3,
    closeStrMin: 0.65,
    ampMaxMult: 1.5,
    stopAtrMult: 1.2,
    useEma50: false
  }
};
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
function pad2(n) {
  return n < 10 ? `0${n}` : `${n}`;
}
function formatTaipei(tsMs) {
  const d = new Date(tsMs + 8 * 3600 * 1e3);
  const yr = d.getUTCFullYear();
  const mo = d.getUTCMonth() + 1;
  const da = d.getUTCDate();
  const hr = d.getUTCHours();
  const mi = d.getUTCMinutes();
  const wd = d.getUTCDay();
  return {
    label: `${pad2(mo)}-${pad2(da)} ${pad2(hr)}:${pad2(mi)}`,
    hm: hr * 100 + mi,
    iso: `${yr}-${pad2(mo)}-${pad2(da)}T${pad2(hr)}:${pad2(mi)}:00+08:00`,
    weekday: wd
  };
}
function taipeiDateToMs(yyyymmdd, hh, mm, addDays = 0) {
  const yr = Number(yyyymmdd.slice(0, 4));
  const mo = Number(yyyymmdd.slice(4, 6)) - 1;
  const da = Number(yyyymmdd.slice(6, 8)) + addDays;
  return Date.UTC(yr, mo, da, hh - 8, mm, 0, 0);
}
function parseNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}
async function fetchWithRetry(url, init, retries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(9e3) });
      if (res.ok || attempt === retries) return res;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}
const TAIFEX_PRODUCTS = {
  mxf: { cid: "MXF", pointValue: 50, label: "\u5C0F\u81FA\u6307\u671F" },
  txf: { cid: "TXF", pointValue: 200, label: "\u5927\u81FA\u6307\u671F" },
  tmf: { cid: "TMF", pointValue: 10, label: "\u5FAE\u578B\u81FA\u6307\u671F" }
};
async function fetchTaifexQuoteList(marketType, cid) {
  const res = await fetchWithRetry("https://mis.taifex.com.tw/futures/api/getQuoteList", {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({
      MarketType: marketType,
      SymbolType: "F",
      KindID: "1",
      CID: cid,
      ExpireMonth: "",
      RowSize: "\u5168\u90E8",
      PageNo: "",
      SortColumn: "",
      AscDesc: "A"
    })
  });
  if (!res.ok) throw new Error(`TAIFEX quoteList HTTP ${res.status}`);
  const json = await res.json();
  return json?.RtData?.QuoteList ?? [];
}
async function fetchTaifexChart1M(symbolId) {
  const res = await fetchWithRetry("https://mis.taifex.com.tw/futures/api/getChartData1M", {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({ SymbolID: symbolId })
  });
  if (!res.ok) throw new Error(`TAIFEX chart1M HTTP ${res.status}`);
  const json = await res.json();
  return {
    quote: json?.RtData?.Quote ?? {},
    ticks: json?.RtData?.Ticks ?? []
  };
}
function pickFrontMonthContract(list, cid, suffix) {
  const monthlyRe = new RegExp(`^${cid}[A-L]\\d-(F|M)$`);
  const monthly = list.filter((q) => typeof q.SymbolID === "string" && monthlyRe.test(q.SymbolID) && q.SymbolID.endsWith(suffix));
  const pool = monthly.length > 0 ? monthly : list.filter((q) => typeof q.SymbolID === "string" && q.SymbolID.endsWith(suffix));
  if (pool.length === 0) return null;
  return pool.sort((a, b) => (parseNum(b.CTotalVolume) || 0) - (parseNum(a.CTotalVolume) || 0))[0];
}
function resampleTaifexTicksTo15m(ticks, baseCDate, isNight) {
  const buckets = /* @__PURE__ */ new Map();
  for (const row of ticks) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const tStr = String(row[0]).padStart(6, "0");
    let hh = Number(tStr.slice(0, 2));
    let mm = Number(tStr.slice(2, 4));
    if (mm >= 60) {
      hh += Math.floor(mm / 60);
      mm = mm % 60;
    }
    const o = parseNum(row[1]);
    const h = parseNum(row[2]);
    const l = parseNum(row[3]);
    const c = parseNum(row[4]);
    const v = Math.max(0, parseNum(row[5]) || 0);
    if (!Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c) || o <= 0) continue;
    let totalMin = hh * 60 + mm - 1;
    if (totalMin < 0) totalMin += 24 * 60;
    const bHr = Math.floor(totalMin / 60) % 24;
    const bMin = Math.floor(totalMin % 60 / 15) * 15;
    const addDays = isNight && bHr < 12 ? 1 : 0;
    const ts = taipeiDateToMs(baseCDate, bHr, bMin, addDays);
    const existing = buckets.get(ts);
    if (!existing) {
      const fmt = formatTaipei(ts);
      buckets.set(ts, {
        ts,
        label: fmt.label,
        hm: fmt.hm,
        session: isNight ? "night" : "day",
        open: o,
        high: h,
        low: l,
        close: c,
        volume: v
      });
    } else {
      existing.high = Math.max(existing.high, h);
      existing.low = Math.min(existing.low, l);
      existing.close = c;
      existing.volume += v;
    }
  }
  return Array.from(buckets.values()).sort((a, b) => a.ts - b.ts);
}
async function loadMarketData(market) {
  const prod = TAIFEX_PRODUCTS[market] ?? TAIFEX_PRODUCTS.mxf;
  const cid = prod.cid;
  const [dayList, nightList] = await Promise.all([
    fetchTaifexQuoteList("0", cid),
    fetchTaifexQuoteList("1", cid)
  ]);
  const spotQuote = dayList.find((q) => typeof q.SymbolID === "string" && q.SymbolID.endsWith("-S")) ?? nightList.find((q) => typeof q.SymbolID === "string" && q.SymbolID.endsWith("-P"));
  const dayFront = pickFrontMonthContract(dayList, cid, "-F");
  const nightFront = pickFrontMonthContract(nightList, cid, "-M");
  if (!dayFront && !nightFront) {
    throw new Error(`\u7121\u6CD5\u53D6\u5F97\u671F\u4EA4\u6240 ${cid} \u5408\u7D04\u5831\u50F9`);
  }
  const [dayChart, nightChart] = await Promise.all([
    dayFront ? fetchTaifexChart1M(dayFront.SymbolID) : Promise.resolve({ quote: {}, ticks: [] }),
    nightFront ? fetchTaifexChart1M(nightFront.SymbolID) : Promise.resolve({ quote: {}, ticks: [] })
  ]);
  const dayDate = String(dayChart.quote?.CDate || dayFront?.CDate || "");
  const nightDate = String(nightChart.quote?.CDate || nightFront?.CDate || "");
  const dayBars = dayDate && dayChart.ticks.length ? resampleTaifexTicksTo15m(dayChart.ticks, dayDate, false) : [];
  const nightBars = nightDate && nightChart.ticks.length ? resampleTaifexTicksTo15m(nightChart.ticks, nightDate, true) : [];
  const combined = [...dayBars, ...nightBars].sort((a, b) => a.ts - b.ts);
  const latestBar = combined[combined.length - 1];
  const isNightLatest = latestBar?.session === "night";
  const activeQuote = isNightLatest ? nightFront : dayFront;
  const lastPrice = parseNum(activeQuote?.CLastPrice) || latestBar?.close || 0;
  const refPrice = parseNum(activeQuote?.CRefPrice) || parseNum((isNightLatest ? nightChart : dayChart).quote?.CRefPrice) || lastPrice;
  const spotPrice = parseNum(spotQuote?.CLastPrice);
  const diff = Number((lastPrice - refPrice).toFixed(2));
  const diffRate = refPrice > 0 ? Number((diff / refPrice * 100).toFixed(2)) : 0;
  const dayHigh = dayBars.length ? Math.max(...dayBars.map((b) => b.high)) : null;
  const dayLow = dayBars.length ? Math.min(...dayBars.map((b) => b.low)) : null;
  const nightHigh = nightBars.length ? Math.max(...nightBars.map((b) => b.high)) : null;
  const nightLow = nightBars.length ? Math.min(...nightBars.map((b) => b.low)) : null;
  return {
    source: "\u81FA\u7063\u671F\u8CA8\u4EA4\u6613\u6240 TAIFEX MIS \u5B98\u65B9\u5373\u6642\u884C\u60C5",
    symbol: activeQuote?.SymbolID ?? cid,
    displayName: `${activeQuote?.DispCName ?? prod.label} (${activeQuote?.SymbolID ?? cid})`,
    pointValue: prod.pointValue,
    marketType: "taifex",
    bars: combined,
    liveQuote: {
      lastPrice,
      refPrice,
      diff,
      diffRate,
      spotPrice: Number.isFinite(spotPrice) ? spotPrice : null,
      basis: Number.isFinite(spotPrice) ? Number((lastPrice - spotPrice).toFixed(2)) : null,
      totalVolume: parseNum(activeQuote?.CTotalVolume) || 0,
      openInterest: parseNum(activeQuote?.OpenInterest) || null,
      activeSession: isNightLatest ? "\u591C\u76E4 (\u76E4\u5F8C)" : "\u65E5\u76E4 (\u4E00\u822C)",
      contractCode: activeQuote?.SymbolID ?? cid,
      quoteDate: isNightLatest ? nightDate : dayDate,
      quoteTime: activeQuote?.CTime ?? ""
    },
    sessionStats: {
      dayDate,
      dayBarsCount: dayBars.length,
      dayHigh,
      dayLow,
      dayClose: dayBars.length ? dayBars[dayBars.length - 1].close : null,
      nightDate,
      nightBarsCount: nightBars.length,
      nightHigh,
      nightLow,
      nightClose: nightBars.length ? nightBars[nightBars.length - 1].close : null
    }
  };
}
function isMainSession(hm, marketType) {
  if (marketType === "taifex") {
    return hm >= 900 && hm < 1330 || hm >= 2e3 || hm < 30;
  }
  if (marketType === "tw_stock") {
    return hm >= 915 && hm < 1330;
  }
  return hm >= 2e3 || hm < 500;
}
function getMarketClockStatus() {
  const nowFmt = formatTaipei(Date.now());
  const { hm, weekday, iso } = nowFmt;
  let tradingState = "closed";
  if (weekday >= 1 && weekday <= 5 && hm >= 845 && hm <= 1345) {
    tradingState = "day_open";
  } else if (weekday >= 1 && weekday <= 5 && hm >= 1500 || weekday >= 2 && weekday <= 6 && hm < 500) {
    tradingState = "night_open";
  }
  const inMainWindow = tradingState !== "closed" && (hm >= 900 && hm < 1330 || hm >= 2e3 || hm < 30);
  return { taipeiNow: iso, hm, weekday, tradingState, inMainWindow };
}
function computeIndicatorsAndScan(bars, preset, marketType) {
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
  const alphaAtr = 1 / 14;
  const alpha13 = 2 / (13 + 1);
  const alpha50 = 2 / (50 + 1);
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const prevC = i > 0 ? bars[i - 1].close : b.close;
    const tr = Math.max(b.high - b.low, Math.abs(b.high - prevC), Math.abs(b.low - prevC));
    atr14[i] = i === 0 ? tr : alphaAtr * tr + (1 - alphaAtr) * atr14[i - 1];
    ema13[i] = i === 0 ? b.close : alpha13 * b.close + (1 - alpha13) * ema13[i - 1];
    ema50[i] = i === 0 ? b.close : alpha50 * b.close + (1 - alpha50) * ema50[i - 1];
    const atrWin = Math.min(40, i + 1);
    if (i >= 19) {
      let s = 0;
      for (let k = i - atrWin + 1; k <= i; k++) s += atr14[k];
      atrSma40[i] = s / atrWin;
    }
    if (i >= 19) {
      let s = 0;
      for (let k = i - 19; k <= i; k++) s += bars[k].volume;
      volSma20[i] = s / 20;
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
  const evalBar = (i) => {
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
    const sessionOk = isMainSession(b.hm, marketType);
    const compBoxOk = Number.isFinite(compRatio) && compRatio <= preset.compAtrMult;
    const atrBelowMaOk = Number.isFinite(atrMa) && atr < atrMa;
    const isCompressed = compBoxOk && atrBelowMaOk;
    const trendDir = b.close >= e50 ? "long" : "short";
    const breakoutLong = Number.isFinite(hh) && b.close > hh;
    const breakoutShort = Number.isFinite(ll) && b.close < ll;
    const dirLongAllowed = !preset.useEma50 || b.close > e50;
    const dirShortAllowed = !preset.useEma50 || b.close < e50;
    const volOk = !Number.isFinite(volMa) || volMa === 0 ? true : b.volume >= preset.volMult * volMa;
    const rangeOk = Number.isFinite(ampRatio) && ampRatio <= preset.ampMaxMult;
    const longSignal = sessionOk && isCompressed && breakoutLong && dirLongAllowed && strLong >= preset.closeStrMin && volOk && rangeOk;
    const shortSignal = sessionOk && isCompressed && breakoutShort && dirShortAllowed && strShort >= preset.closeStrMin && volOk && rangeOk;
    const activeDir = longSignal ? "long" : shortSignal ? "short" : breakoutLong ? "long" : breakoutShort ? "short" : trendDir;
    const candStop = activeDir === "long" ? Math.max(Number.isFinite(ll) ? ll : b.low, b.close - preset.stopAtrMult * atr) : Math.min(Number.isFinite(hh) ? hh : b.high, b.close + preset.stopAtrMult * atr);
    const stopDist = Math.max(1, Math.abs(b.close - candStop));
    return {
      index: i,
      bar: b,
      indicators: {
        atr14: round2(atr),
        atrSma40: round2(atrMa),
        ema13: round2(e13),
        ema50: round2(e50),
        volSma20: round2(volMa),
        hh6: round2(hh),
        ll6: round2(ll),
        boxRange: round2(boxRange),
        compRatio: round2(compRatio),
        ampRatio: round2(ampRatio),
        volRatio: round2(volRatio),
        strLong: round2(strLong),
        strShort: round2(strShort),
        prev2Low: round2(prev2Low[i]),
        prev2High: round2(prev2High[i])
      },
      flags: {
        sessionOk,
        compBoxOk,
        atrBelowMaOk,
        isCompressed,
        trendDir,
        breakoutLong,
        breakoutShort,
        dirLongAllowed,
        dirShortAllowed,
        volOk,
        rangeOk,
        longSignal,
        shortSignal
      },
      activeDir,
      tradePlan: {
        direction: activeDir,
        entryPrice: round2(b.close),
        stopPrice: round2(candStop),
        stopDist: round2(stopDist),
        beTriggerPrice: round2(activeDir === "long" ? b.close + 1.5 * stopDist : b.close - 1.5 * stopDist),
        beStopPrice: round2(activeDir === "long" ? b.close + 5 : b.close - 5),
        target3RPrice: round2(activeDir === "long" ? b.close + 3 * stopDist : b.close - 3 * stopDist),
        chandelierPrice: round2(activeDir === "long" ? b.high - 2 * atr : b.low + 2 * atr),
        ema13Exit: round2(e13),
        lock3RPrice: round2(activeDir === "long" ? prev2Low[i] : prev2High[i])
      }
    };
  };
  const recentSignals = [];
  const signalMap = /* @__PURE__ */ new Map();
  const warmupStart = Math.min(20, Math.max(0, n - 1));
  for (let i = warmupStart; i < n; i++) {
    const ev = evalBar(i);
    if (ev.flags.longSignal || ev.flags.shortSignal) {
      const dir = ev.flags.longSignal ? "long" : "short";
      signalMap.set(i, dir);
      recentSignals.push({
        time: ev.bar.label,
        dir,
        entry: ev.tradePlan.entryPrice,
        stop: ev.tradePlan.stopPrice,
        stopDist: ev.tradePlan.stopDist,
        target3R: ev.tradePlan.target3RPrice,
        compRatio: ev.indicators.compRatio,
        volRatio: ev.indicators.volRatio,
        closeStr: dir === "long" ? ev.indicators.strLong : ev.indicators.strShort
      });
    }
  }
  const latestIdx = n - 1;
  const latest = latestIdx >= 0 ? evalBar(latestIdx) : null;
  const gates = latest ? [
    {
      id: "session",
      title: "\u4E3B\u529B\u6D41\u52D5\u6027\u6642\u6BB5",
      rule: marketType === "taifex" ? "09:00\u201313:30 \u6216 20:00\u201300:30" : marketType === "tw_stock" ? "09:15\u201313:30" : "20:00\u201305:00",
      actual: latest.bar.label.slice(6),
      passed: latest.flags.sessionOk
    },
    {
      id: "compression",
      title: "6K \u6CE2\u52D5\u58D3\u7E2E + \u4F4E\u71B5 ATR",
      rule: `\u5340\u9593 \u2264 ${preset.compAtrMult}\xD7ATR \u4E14 ATR < MA40`,
      actual: `${latest.indicators.compRatio ?? "\u2014"}\xD7ATR \uFF5C ATR ${latest.indicators.atr14 ?? "\u2014"} vs ${latest.indicators.atrSma40 ?? "\u2014"}`,
      passed: latest.flags.isCompressed
    },
    {
      id: "trend",
      title: preset.useEma50 ? "EMA(50) \u9806\u52E2\u65B9\u5411" : "\u96D9\u5411\u7121\u8DA8\u52E2\u6FFE\u7DB2",
      rule: preset.useEma50 ? "\u505A\u591A\u9700 > EMA50\uFF1B\u505A\u7A7A\u9700 < EMA50" : "\u591A\u7A7A\u7686\u5141\u8A31",
      actual: `${latest.bar.close} ${latest.bar.close >= (latest.indicators.ema50 ?? 0) ? ">" : "<"} EMA50 (${latest.indicators.ema50 ?? "\u2014"}) \u2192 \u504F${latest.flags.trendDir === "long" ? "\u591A" : "\u7A7A"}`,
      passed: preset.useEma50 ? latest.activeDir === "long" ? latest.flags.dirLongAllowed : latest.flags.dirShortAllowed : true
    },
    {
      id: "breakout",
      title: "\u9996\u6B21\u8D77\u7206 + \u6536\u76E4\u5F37\u5EA6",
      rule: `\u7A81\u7834 6K \u7BB1\u9AD4\u4E14\u5F37\u5EA6 \u2265 ${preset.closeStrMin}`,
      actual: latest.flags.breakoutLong ? `\u7A81\u7834\u7BB1\u9802 ${latest.indicators.hh6} \uFF5C \u5F37\u5EA6 ${latest.indicators.strLong}` : latest.flags.breakoutShort ? `\u8DCC\u7834\u7BB1\u5E95 ${latest.indicators.ll6} \uFF5C \u5F37\u5EA6 ${latest.indicators.strShort}` : `\u7BB1\u9AD4\u5167 [${latest.indicators.ll6 ?? "\u2014"} ~ ${latest.indicators.hh6 ?? "\u2014"}]`,
      passed: latest.flags.breakoutLong && (latest.indicators.strLong ?? 0) >= preset.closeStrMin || latest.flags.breakoutShort && (latest.indicators.strShort ?? 0) >= preset.closeStrMin
    },
    {
      id: "volume",
      title: "\u8D77\u7206\u91CF\u80FD\u78BA\u8A8D",
      rule: `\u6210\u4EA4\u91CF \u2265 ${preset.volMult}\xD7 20K \u5747\u91CF`,
      actual: `${latest.indicators.volRatio ?? "\u2014"}\xD7 (${Math.round(latest.bar.volume)} / \u5747 ${Math.round(latest.indicators.volSma20 ?? 0)})`,
      passed: latest.flags.volOk
    },
    {
      id: "amplitude",
      title: "\u55AE\u6839\u632F\u5E45\u4E0D\u8FFD\u672B\u7AEF",
      rule: `\u55AE\u6839\u632F\u5E45 \u2264 ${preset.ampMaxMult}\xD7 ATR(14)`,
      actual: `${latest.indicators.ampRatio ?? "\u2014"}\xD7ATR (${round2(latest.bar.high - latest.bar.low)} \u9EDE)`,
      passed: latest.flags.rangeOk
    }
  ] : [];
  const passedCount = gates.filter((g) => g.passed).length;
  let verdict = "PASS";
  let verdictTitle = "\u7A7A\u624B\u89C0\u671B (PASS)";
  let verdictDetail = "\u76EE\u524D\u76E4\u9762\u672A\u540C\u6642\u7B26\u5408\u6CE2\u52D5\u58D3\u7E2E\u8207\u8D77\u7206\u689D\u4EF6\uFF0C\u56B4\u5B88\u964D\u71B5\u539F\u5247\u4E0D\u52C9\u5F37\u51FA\u624B\u3002";
  if (latest?.flags.longSignal) {
    verdict = "LONG_SIGNAL";
    verdictTitle = "\u89F8\u767C\u505A\u591A\u8D77\u7206\u8A0A\u865F (LONG)";
    verdictDetail = `6 \u9053\u9598\u9580\u5168\u6578\u901A\u904E\uFF01\u7A81\u7834\u7BB1\u9802 ${latest.indicators.hh6} \u4E14\u9806\u52E2\u7AD9\u4E0A EMA(50)\uFF0C\u53EF\u4F9D 0.5R \u52D5\u614B\u505C\u640D\u8A08\u756B\u9032\u5834\u3002`;
  } else if (latest?.flags.shortSignal) {
    verdict = "SHORT_SIGNAL";
    verdictTitle = "\u89F8\u767C\u505A\u7A7A\u8D77\u7206\u8A0A\u865F (SHORT)";
    verdictDetail = `6 \u9053\u9598\u9580\u5168\u6578\u901A\u904E\uFF01\u8DCC\u7834\u7BB1\u5E95 ${latest.indicators.ll6} \u4E14\u9806\u52E2\u4F4D\u65BC EMA(50) \u4E0B\u65B9\uFF0C\u53EF\u4F9D 0.5R \u52D5\u614B\u505C\u640D\u8A08\u756B\u9032\u5834\u3002`;
  } else if (latest?.flags.isCompressed) {
    verdict = "COMPRESSED_WATCH";
    verdictTitle = "\u6CE2\u52D5\u58D3\u7E2E\u84C4\u52E2\u4E2D (WATCH)";
    const watchEdge = latest.flags.trendDir === "long" ? `\u5BC6\u5207\u95DC\u6CE8\u5411\u4E0A\u7A81\u7834\u7BB1\u9802 ${latest.indicators.hh6}` : `\u5BC6\u5207\u95DC\u6CE8\u5411\u4E0B\u8DCC\u7834\u7BB1\u5E95 ${latest.indicators.ll6}`;
    verdictDetail = `\u7C4C\u78BC\u5DF2\u9032\u5165\u72F9\u5E45\u51DD\u805A\u5340\uFF08${latest.indicators.compRatio}\xD7ATR \u4E14 ATR \u4F4E\u65BC\u5747\u7DDA\uFF09\uFF0C${watchEdge} \u4E26\u78BA\u8A8D\u91CF\u80FD \u2265 ${preset.volMult}\xD7 \u5747\u91CF\u3002`;
  }
  const sliceStart = Math.max(0, n - 80);
  const chartBars = [];
  for (let i = sliceStart; i < n; i++) {
    const b = bars[i];
    chartBars.push({
      label: b.label,
      session: b.session,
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
  return {
    verdict,
    verdictTitle,
    verdictDetail,
    passedCount,
    totalGates: gates.length,
    gates,
    latestBar: latest?.bar ?? null,
    latestIndicators: latest?.indicators ?? null,
    tradePlan: latest?.tradePlan ?? null,
    recentSignals: recentSignals.slice(-12).reverse(),
    chartBars,
    warmupBars: n
  };
}
function round2(v) {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}
async function runMXFScan(opts = {}) {
  const market = (opts.market || "mxf").toLowerCase();
  const presetKey = (opts.presetKey || "v4").toLowerCase();
  const preset = PRESETS[presetKey] ?? PRESETS.v4;
  const envCap = Number(globalThis.process?.env?.ACCOUNT_CAPITAL_NTD);
  const envRisk = Number(globalThis.process?.env?.RISK_PER_TRADE_PCT);
  const capitalNtd = Number.isFinite(Number(opts.capitalNtd)) && Number(opts.capitalNtd) > 0
    ? Number(opts.capitalNtd)
    : Number.isFinite(envCap) && envCap > 0
      ? envCap
      : DEFAULT_CAPITAL_NTD;
  const riskPct = Number.isFinite(Number(opts.riskPct)) && Number(opts.riskPct) > 0
    ? Number(opts.riskPct)
    : Number.isFinite(envRisk) && envRisk > 0
      ? envRisk
      : DEFAULT_RISK_PCT;
  const clock = getMarketClockStatus();
  const data = await loadMarketData(market);
  const scan = computeIndicatorsAndScan(data.bars, preset, data.marketType);
  const riskPlan = scan.tradePlan
    ? computeMXFRiskPlan({
        entryPrice: scan.tradePlan.entryPrice,
        stopDist: scan.tradePlan.stopDist,
        pointValue: data.pointValue,
        capitalNtd,
        riskPct,
      })
    : null;
  scan.riskPlan = riskPlan;
  const lastClose = scan.latestBar?.close ?? data.liveQuote.lastPrice;
  const ema50Val = scan.latestIndicators?.ema50 ?? lastClose;
  const ema50DiffPct = ema50Val ? Number(((lastClose - ema50Val) / ema50Val * 100).toFixed(2)) : 0;
  const atrVal = scan.latestIndicators?.atr14 ?? 0;
  const atrMaVal = scan.latestIndicators?.atrSma40 ?? atrVal;
  const volRegime = atrVal < atrMaVal ? "\u4F4E\u6CE2\u58D3\u7E2E\uFF08\u9069\u5408\u7B49\u5F85\u8D77\u7206\uFF09" : "\u9AD8\u71B5\u64F4\u5F35\uFF08\u5EFA\u8B70\u7A7A\u624B\u907F\u958B\uFF09";
  return {
    ok: true,
    scannedAt: clock.taipeiNow,
    clock,
    market: {
      id: market,
      source: data.source,
      symbol: data.symbol,
      displayName: data.displayName,
      pointValue: data.pointValue
    },
    preset,
    liveQuote: data.liveQuote,
    sessionStats: data.sessionStats,
    riskPlan,
    dailyBrief: {
      trendBias: lastClose >= ema50Val ? "\u504F\u591A\u683C\u5C40 (Close > EMA50)" : "\u504F\u7A7A\u683C\u5C40 (Close < EMA50)",
      ema50DiffPct,
      volRegime,
      watchLongTrigger: scan.latestIndicators?.hh6 ?? null,
      watchShortTrigger: scan.latestIndicators?.ll6 ?? null,
      summaryNote: scan.verdict === "LONG_SIGNAL" || scan.verdict === "SHORT_SIGNAL" ? scan.verdictDetail : scan.verdict === "COMPRESSED_WATCH" ? `\u76EE\u524D\u8655\u65BC\u4F4E\u6CE2\u58D3\u7E2E\u5340\uFF0C\u5EFA\u8B70\u8A2D\u597D\u50F9\u4F4D\u8B66\u793A\uFF1A\u591A\u65B9\u770B\u7AD9\u4E0A ${scan.latestIndicators?.hh6 ?? "\u2014"}\u3001\u7A7A\u65B9\u770B\u8DCC\u7834 ${scan.latestIndicators?.ll6 ?? "\u2014"}\uFF08\u4F9D EMA50 \u76EE\u524D\u50C5\u512A\u5148\u8003\u91CF${lastClose >= ema50Val ? "\u505A\u591A" : "\u505A\u7A7A"}\uFF09\u3002` : `\u76EE\u524D\u6CE2\u52D5 ${volRegime}\uFF0C\u8207 EMA(50) \u4E56\u96E2 ${ema50DiffPct >= 0 ? "+" : ""}${ema50DiffPct}%\u3002\u672A\u898B\u4E7E\u6DE8\u7C4C\u78BC\u51DD\u805A\u7BB1\u9AD4\u524D\uFF0C\u7DAD\u6301\u7A7A\u624B\u89C0\u671B\u3002`
    },
    scan
  };
}
var stdin_default = async (req, _context) => {
  try {
    const url = new URL(req.url);
    const payload = await runMXFScan({
      market: url.searchParams.get("market") || "mxf",
      presetKey: url.searchParams.get("preset") || "v4"
    });
    return new Response(JSON.stringify(payload), {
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
        error: err?.message || "\u7121\u6CD5\u53D6\u5F97\u5373\u6642\u884C\u60C5\u8CC7\u6599\uFF0C\u8ACB\u7A0D\u5F8C\u91CD\u8A66",
        scannedAt: formatTaipei(Date.now()).iso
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
  path: "/api/scan",
  method: ["GET"]
};
export {
  config,
  stdin_default as default,
  runMXFScan
};
