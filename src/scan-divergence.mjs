// Pure ESM Causal Divergence Scanner (60m RSI Immediate_2R + 30m OBV Neckline_BOS_Trail)
// Cloudflare Workers & Node.js 22 compatible (zero node:* imports).
// Strictly zero-lookahead: evaluates only CLOSED session-aligned bars (barEndMs <= nowMs),
// matching the 9-year backtested rules (2018-2026) bit-for-bit.

import {
  DEFAULT_CAPITAL_NTD,
  computeDivergenceRiskPlan,
} from "./risk-sizing.mjs"
import {
  SEED_BARS_30M,
  SEED_BARS_60M,
  SEED_CONTRACT,
} from "./div-seed-bars.mjs"

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

export const DIV_PRODUCTS = {
  tmf: { cid: "TMF", finmindId: "TMF", pointValue: 10, rtPts: 9.2, label: "微型臺指期" },
  mxf: { cid: "MXF", finmindId: "MTX", pointValue: 50, rtPts: 4.5, label: "小臺指期" },
  txf: { cid: "TXF", finmindId: "TX", pointValue: 200, rtPts: 3.0, label: "大臺指期" },
}

export const DIV_DEFAULTS = {
  pivotLeft: 5,
  pivotRight: 3,
  minSep: 5,
  maxSep: 60,
  lookbackPivots: 3,
  rsiLength: 14,
  rsiOversoldZone: 40.0,
  atrLength: 14,
  rsiMinRiskPct: 0.0020, // 60m scale-invariant min risk 0.20%
  obvMinRiskPct: 0.0015, // 30m scale-invariant min risk 0.15%
  minRiskAtrMult: 0.35,
  maxRiskAtrMult: 6.0,
  obvBosExpiryBars: 35,
  obvTrailAtrMult: 2.5,
  maxBars60m: 220,
  maxBars30m: 380,
  minWarmupBars: 76, // Exact parity with Python i >= 75 (76th bar = index 75)
  maxContractsCap: 5, // Frozen CRO governance hard cap per engine
  // Balanced Option-B presets from 9Y integration audit:
  // Single engine (Bal_TMF50 + 60m RSI): 0.75%R, 40% notional cap
  // Dual engine   (Bal_TMF60 + RSI + OBV): 0.50%R each, 35% notional cap each
  singleRsiRiskPct: 0.0075,
  singleRsiNotionalCap: 0.40,
  dualRsiRiskPct: 0.0050,
  dualRsiNotionalCap: 0.35,
  dualObvRiskPct: 0.0050,
  dualObvNotionalCap: 0.35,
}

function pad2(n) {
  return n < 10 ? `0${n}` : `${n}`
}

function round2(v) {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null
}

function parseNum(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : NaN
}

export function formatTaipeiTs(tsMs) {
  const d = new Date(tsMs + 8 * 3600 * 1000)
  const yr = d.getUTCFullYear()
  const mo = d.getUTCMonth() + 1
  const da = d.getUTCDate()
  const hr = d.getUTCHours()
  const mi = d.getUTCMinutes()
  const wd = d.getUTCDay()
  return {
    label: `${pad2(mo)}-${pad2(da)} ${pad2(hr)}:${pad2(mi)}`,
    dateStr: `${yr}-${pad2(mo)}-${pad2(da)}`,
    hm: hr * 100 + mi,
    iso: `${yr}-${pad2(mo)}-${pad2(da)}T${pad2(hr)}:${pad2(mi)}:00+08:00`,
    weekday: wd,
  }
}

function taipeiDateToMs(yyyymmdd, hh, mm, addDays = 0) {
  const yr = Number(yyyymmdd.slice(0, 4))
  const mo = Number(yyyymmdd.slice(4, 6)) - 1
  const da = Number(yyyymmdd.slice(6, 8)) + addDays
  return Date.UTC(yr, mo, da, hh - 8, mm, 0, 0)
}

async function fetchWithRetry(url, init, retries = 2) {
  let lastErr
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(9000) })
      if (res.ok || attempt === retries) return res
      lastErr = new Error(`HTTP ${res.status}`)
    } catch (err) {
      lastErr = err
    }
    await new Promise((r) => setTimeout(r, 250 * (attempt + 1)))
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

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
      RowSize: "全部",
      PageNo: "",
      SortColumn: "",
      AscDesc: "A",
    }),
  })
  if (!res.ok) throw new Error(`TAIFEX quoteList HTTP ${res.status}`)
  const json = await res.json()
  return json?.RtData?.QuoteList ?? []
}

async function fetchTaifexChart1M(symbolId) {
  const res = await fetchWithRetry("https://mis.taifex.com.tw/futures/api/getChartData1M", {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({ SymbolID: symbolId }),
  })
  if (!res.ok) throw new Error(`TAIFEX chart1M HTTP ${res.status}`)
  const json = await res.json()
  return {
    quote: json?.RtData?.Quote ?? {},
    ticks: json?.RtData?.Ticks ?? [],
  }
}

function pickFrontMonthContract(list, cid, suffix) {
  const monthlyRe = new RegExp(`^${cid}[A-L]\\d-(F|M)$`)
  const monthly = list.filter((q) => typeof q.SymbolID === "string" && monthlyRe.test(q.SymbolID) && q.SymbolID.endsWith(suffix))
  const pool = monthly.length > 0 ? monthly : list.filter((q) => typeof q.SymbolID === "string" && q.SymbolID.endsWith(suffix))
  if (pool.length === 0) return null
  return pool.sort((a, b) => (parseNum(b.CTotalVolume) || 0) - (parseNum(a.CTotalVolume) || 0))[0]
}

// Convert TAIFEX SymbolID month code (e.g. TMFA7-F -> 202701, TMFL6-M -> 202612) to YYYYMM
export function parseContractMonthFromSymbol(symbolId, refYear = 2026) {
  const m = String(symbolId || "").match(/^[A-Z]{2,4}([A-L])(\d)-(F|M)$/)
  if (!m) return null
  const mo = m[1].charCodeAt(0) - 64 // A=1 .. L=12
  const yrDigit = Number(m[2])
  const decade = Math.floor(refYear / 10) * 10
  let yr = decade + yrDigit
  if (yr < refYear - 2) yr += 10
  if (yr > refYear + 7) yr -= 10
  return `${yr}${pad2(mo)}`
}

// Session-aligned TAIFEX 1m -> tfMin resampling (100% identical to backtest build_mtx_dataset.py):
//   Day   (08:45..13:45): 60m -> 08:45, 09:45, 10:45, 11:45, 12:45; 30m -> 08:45, 09:15..13:15
//   Night (15:00..05:00): 60m -> 15:00, 16:00..04:00;               30m -> 15:00, 15:30..04:30
export function resampleTaifexTicksToBars(ticks, baseCDate, isNight, tfMin, contractMonth = null) {
  const buckets = new Map()
  if (!baseCDate || !Array.isArray(ticks)) return []
  for (const row of ticks) {
    if (!Array.isArray(row) || row.length < 6) continue
    const tStr = String(row[0]).padStart(6, "0")
    let hh = Number(tStr.slice(0, 2))
    let mm = Number(tStr.slice(2, 4))
    if (mm >= 60) {
      hh += Math.floor(mm / 60)
      mm = mm % 60
    }
    const o = parseNum(row[1])
    const h = parseNum(row[2])
    const l = parseNum(row[3])
    const c = parseNum(row[4])
    const v = Math.max(0, parseNum(row[5]) || 0)
    if (!Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c) || o <= 0) continue

    // TAIFEX MIS ticks are right-labeled (084600 = 08:45..08:46), shift -1 min to left-labeled bar start
    let totalMin = hh * 60 + mm - 1
    if (totalMin < 0) totalMin += 24 * 60
    const curHr = Math.floor(totalMin / 60) % 24
    const curMin = totalMin % 60
    const tot = curHr * 60 + curMin

    let minsOff
    let sessStartMs
    if (!isNight) {
      minsOff = Math.max(0, Math.min(299, tot - (8 * 60 + 45)))
      sessStartMs = taipeiDateToMs(baseCDate, 8, 45, 0)
    } else {
      const isEarlyAm = curHr < 6
      minsOff = Math.max(0, Math.min(839, isEarlyAm ? tot + 9 * 60 : tot - 15 * 60))
      sessStartMs = taipeiDateToMs(baseCDate, 15, 0, 0)
    }

    const bucketOff = Math.floor(minsOff / tfMin) * tfMin
    const ts = sessStartMs + bucketOff * 60 * 1000
    const existing = buckets.get(ts)
    if (!existing) {
      const fmt = formatTaipeiTs(ts)
      buckets.set(ts, {
        ts,
        label: fmt.label,
        session: isNight ? "night" : "day",
        contract: contractMonth || null,
        open: o,
        high: h,
        low: l,
        close: c,
        volume: v,
      })
    } else {
      existing.high = Math.max(existing.high, h)
      existing.low = Math.min(existing.low, l)
      existing.close = c
      existing.volume += v
    }
  }
  return Array.from(buckets.values()).sort((a, b) => a.ts - b.ts)
}

export function unpackSeedBars(packedRows, contractMonth = SEED_CONTRACT) {
  return (packedRows || []).map((r) => {
    const ts = Number(r[0])
    const fmt = formatTaipeiTs(ts)
    const rawContract = r[7] || contractMonth
    return {
      ts,
      label: fmt.label,
      session: r[6] === "d" ? "day" : "night",
      contract: rawContract,
      panamaBasisContract: r[8] || rawContract,
      panamaCumShift: Number.isFinite(Number(r[9])) ? Number(r[9]) : 0,
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[5]),
    }
  })
}

export function packBarsForStorage(bars, maxCount) {
  const sliced = (bars || []).slice(-maxCount)
  return sliced.map((b) => [
    b.ts,
    round2(b.open),
    round2(b.high),
    round2(b.low),
    round2(b.close),
    Math.round(b.volume || 0),
    b.session === "day" ? "d" : "n",
    b.contract || null,
    b.panamaBasisContract || b.contract || null,
    round2(Number.isFinite(Number(b.panamaCumShift)) ? Number(b.panamaCumShift) : 0) ?? 0,
  ])
}

// Merge stored historical bars with fresh live bars, applying Panama backward rollover adjustment
// across EVERY adjacent contract seam (including intra-batch rollovers!) and preserving already-applied
// basis shifts when overlapping raw historical bars are re-sent.
export function mergeBarsWithPanama(storedBars, freshBars, { maxBars = 220, rolloverSpreadOverride = null } = {}) {
  const prev = Array.isArray(storedBars)
    ? storedBars.map((b) => ({
        ...b,
        panamaBasisContract: b.panamaBasisContract || b.contract || null,
        panamaCumShift: Number.isFinite(Number(b.panamaCumShift)) ? Number(b.panamaCumShift) : 0,
      }))
    : []
  const next = Array.isArray(freshBars)
    ? freshBars.map((b) => ({
        ...b,
        panamaBasisContract: b.panamaBasisContract || b.contract || null,
        panamaCumShift: Number.isFinite(Number(b.panamaCumShift)) ? Number(b.panamaCumShift) : 0,
      }))
    : []
  if (next.length === 0) return { bars: prev.slice(-maxBars), rolled: false, rollSpread: 0, rollCount: 0 }

  // Merge by timestamp first:
  // If an incoming raw bar overlaps an already-Panama-shifted bar from the SAME raw contract,
  // re-apply existing.panamaCumShift so replaying overlapping raw [A, B] bars is 100% idempotent!
  const overlapPrevByTs = new Map()
  for (const b of prev) overlapPrevByTs.set(b.ts, b)

  const byTs = new Map()
  for (const b of prev) byTs.set(b.ts, b)
  for (const b of next) {
    const existing = byTs.get(b.ts)
    if (!existing) {
      byTs.set(b.ts, b)
    } else {
      const sameRawContract = Boolean(existing.contract && b.contract && existing.contract === b.contract)
      const incomingIsUnshifted = !b.panamaCumShift && (b.panamaBasisContract === b.contract)
      const existingWasShifted = Boolean(
        existing.panamaBasisContract &&
        existing.contract &&
        existing.panamaBasisContract !== existing.contract &&
        Number.isFinite(existing.panamaCumShift)
      )
      if (sameRawContract && incomingIsUnshifted && existingWasShifted) {
        const sh = existing.panamaCumShift
        byTs.set(b.ts, {
          ...existing,
          ...b,
          open: round2(b.open + sh),
          high: round2(b.high + sh),
          low: round2(b.low + sh),
          close: round2(b.close + sh),
          contract: existing.contract,
          panamaBasisContract: existing.panamaBasisContract,
          panamaCumShift: sh,
        })
      } else {
        byTs.set(b.ts, {
          ...existing,
          ...b,
          contract: b.contract || existing.contract,
          panamaBasisContract: b.panamaBasisContract || b.contract || existing.panamaBasisContract,
          panamaCumShift: Number.isFinite(b.panamaCumShift) ? b.panamaCumShift : 0,
        })
      }
    }
  }
  const merged = Array.from(byTs.values()).sort((a, b) => a.ts - b.ts)

  // Scan every adjacent seam in chronological order for contract transitions (handles intra-batch rolls!)
  let rolled = false
  let totalRollSpread = 0
  let rollCount = 0
  const maxRelSpread = 0.15

  for (let i = 1; i < merged.length; i++) {
    const prevBar = merged[i - 1]
    const curBar = merged[i]
    const prevBasis = prevBar.panamaBasisContract || prevBar.contract
    const curBasis = curBar.panamaBasisContract || curBar.contract
    if (prevBasis && curBasis && prevBasis !== curBasis) {
      let spread = 0
      if (Number.isFinite(rolloverSpreadOverride) && rollCount === 0) {
        spread = Number(rolloverSpreadOverride)
      } else {
        const overlapPrev = overlapPrevByTs.get(curBar.ts)
        const refClose =
          overlapPrev && (overlapPrev.panamaBasisContract || overlapPrev.contract) === prevBasis
            ? overlapPrev.close
            : prevBar.close
        const refOpen =
          overlapPrev && (overlapPrev.panamaBasisContract || overlapPrev.contract) === prevBasis
            ? curBar.close
            : curBar.open
        const cand = refOpen - refClose
        if (Number.isFinite(cand) && refClose > 0 && Math.abs(cand) / refClose < maxRelSpread) {
          spread = cand
        }
      }
      if (spread !== 0) {
        for (let k = 0; k < i; k++) {
          merged[k].open = round2(merged[k].open + spread)
          merged[k].high = round2(merged[k].high + spread)
          merged[k].low = round2(merged[k].low + spread)
          merged[k].close = round2(merged[k].close + spread)
          merged[k].panamaCumShift = round2((merged[k].panamaCumShift || 0) + spread) ?? 0
        }
        rolled = true
        totalRollSpread += spread
        rollCount += 1
        curBar.rollFlag = true
        curBar.rollSpread = round2(spread) ?? 0
      }
      // Track Panama basis separately so repeated merges never double-adjust while preserving raw bar.contract!
      for (let k = 0; k < i; k++) {
        merged[k].panamaBasisContract = curBasis
      }
      curBar.panamaBasisContract = curBasis
    }
  }

  return {
    bars: merged.slice(-maxBars),
    rolled,
    rollSpread: round2(totalRollSpread) ?? 0,
    rollCount,
  }
}

// Strictly separate CLOSED bars from the currently forming live bar (zero lookahead / zero repaint!)
export function splitClosedBars(bars, tfMin, nowMs = Date.now()) {
  const tfMs = tfMin * 60 * 1000
  const closed = []
  let forming = null
  for (const b of bars) {
    const barEndMs = b.ts + tfMs
    // Require bar window elapsed (with 5-second safety buffer) OR a subsequent bar already exists
    if (barEndMs <= nowMs - 5000) {
      closed.push(b)
    } else {
      forming = b
    }
  }
  // If a newer bar already started after an older bar, the older bar is definitely closed
  if (forming && closed.length > 0 && forming.ts < closed[closed.length - 1].ts) {
    closed.push(forming)
    closed.sort((a, b) => a.ts - b.ts)
    forming = null
  }
  return { closed, forming }
}

// ------------------------------------------------------------------ Exact Causal Indicators (Parity with Python)
export function calcWilderAtr(bars, length = 14) {
  const n = bars.length
  const atr = new Array(n).fill(NaN)
  if (n < length) return atr
  const tr = new Array(n).fill(0)
  tr[0] = bars[0].high - bars[0].low
  for (let i = 1; i < n; i++) {
    const prevC = bars[i - 1].close
    tr[i] = Math.max(
      bars[i].high - bars[i].low,
      Math.abs(bars[i].high - prevC),
      Math.abs(bars[i].low - prevC)
    )
  }
  let sum = 0
  for (let i = 0; i < length; i++) sum += tr[i]
  atr[length - 1] = sum / length
  const alpha = 1 / length
  for (let i = length; i < n; i++) {
    atr[i] = atr[i - 1] * (1 - alpha) + tr[i] * alpha
  }
  return atr
}

export function calcWilderRsi(bars, length = 14) {
  const n = bars.length
  const rsi = new Array(n).fill(NaN)
  if (n <= length) return rsi
  let sumG = 0
  let sumL = 0
  for (let i = 1; i <= length; i++) {
    const d = bars[i].close - bars[i - 1].close
    if (d > 0) sumG += d
    else if (d < 0) sumL += -d
  }
  let avgG = sumG / length
  let avgL = sumL / length
  rsi[length] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL)
  for (let i = length + 1; i < n; i++) {
    const d = bars[i].close - bars[i - 1].close
    const g = d > 0 ? d : 0
    const l = d < 0 ? -d : 0
    avgG = (avgG * (length - 1) + g) / length
    avgL = (avgL * (length - 1) + l) / length
    rsi[i] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL)
  }
  return rsi
}

export function calcObv(bars) {
  const n = bars.length
  const obv = new Array(n).fill(0)
  for (let i = 1; i < n; i++) {
    const diff = bars[i].close - bars[i - 1].close
    const v = Number(bars[i].volume) || 0
    obv[i] = obv[i - 1] + (diff > 0 ? v : diff < 0 ? -v : 0)
  }
  return obv
}

// Strictly causal low pivot detector (v2):
// Requires lows[p] <= all `left` prior bars AND lows[p] < all `right` following bars.
// Guarantees 0 disappearing events (exact prefix invariance under truncation at any bar T):
// when equal lows occur within <= `right` bars, only the rightmost equal low is ever confirmed.
export function findCausalLowPivots(lows, left = 5, right = 3) {
  const n = lows.length
  if (n < left + right + 1) return []
  const keep = []
  for (let p = left; p <= n - 1 - right; p++) {
    const val = lows[p]
    let ok = true
    for (let k = p - left; k < p; k++) {
      if (lows[k] < val) {
        ok = false
        break
      }
    }
    if (!ok) continue
    for (let k = p + 1; k <= p + right; k++) {
      if (lows[k] <= val) {
        ok = false
        break
      }
    }
    if (ok) keep.push(p)
  }
  return keep
}

// Exact port of divergence_master_study.py:get_events(..., div_type="regular") for bullish (side=+1)
export function detectBullishDivergenceEvents(bars, ind, {
  left = DIV_DEFAULTS.pivotLeft,
  right = DIV_DEFAULTS.pivotRight,
  minSep = DIV_DEFAULTS.minSep,
  maxSep = DIV_DEFAULTS.maxSep,
  lookbackPivots = DIV_DEFAULTS.lookbackPivots,
  indZoneLow = null,
} = {}) {
  const n = bars.length
  const lows = bars.map((b) => b.low)
  const highs = bars.map((b) => b.high)
  const pivL = findCausalLowPivots(lows, left, right)
  const events = []

  const windowMin = (arr, center) => {
    const s = Math.max(0, center - 1)
    const e = Math.min(n - 1, center + 1)
    let m = Infinity
    for (let k = s; k <= e; k++) {
      if (Number.isFinite(arr[k]) && arr[k] < m) m = arr[k]
    }
    return m === Infinity ? NaN : m
  }

  for (let k = 1; k < pivL.length; k++) {
    const p2 = pivL[k]
    const conf = p2 + right
    if (conf >= n) break
    const lo2 = lows[p2]
    const i2 = windowMin(ind, p2)
    if (!Number.isFinite(i2)) continue

    for (let j = k - 1; j >= Math.max(0, k - lookbackPivots); j--) {
      const p1 = pivL[j]
      const sep = p2 - p1
      if (sep < minSep) continue
      if (sep > maxSep) break
      const lo1 = lows[p1]
      const i1 = windowMin(ind, p1)
      if (!Number.isFinite(i1)) continue

      // Verify lo2 < lo1 AND no intervening bar strictly below lo2
      let minBetween = Infinity
      for (let m = p1 + 1; m < p2; m++) {
        if (lows[m] < minBetween) minBetween = lows[m]
      }
      if (lo2 < lo1 && minBetween >= lo2 && i2 > i1) {
        if (indZoneLow == null || i1 <= indZoneLow) {
          let neck = -Infinity
          for (let m = p1; m <= p2; m++) {
            if (highs[m] > neck) neck = highs[m]
          }
          events.push({
            side: 1,
            confirmIdx: conf,
            confirmBar: bars[conf],
            p1Idx: p1,
            p2Idx: p2,
            p1Bar: bars[p1],
            p2Bar: bars[p2],
            p1Low: lo1,
            p2Low: lo2,
            p1Ind: i1,
            p2Ind: i2,
            p0Price: lo2,
            neckline: neck,
            sepBars: sep,
          })
          break
        }
      }
    }
  }
  return events
}

// ------------------------------------------------------------------ Engine 1: 60m RSI(14) Immediate_2R (Long-Only)
export function evaluateRsi60mImmediate2R(closedBars, opts = {}) {
  const safeOpts = opts && typeof opts === "object" ? opts : {}
  const {
    pointValue = 10,
    rtPts = 9.2,
    capitalNtd = DEFAULT_CAPITAL_NTD,
    riskPct = DIV_DEFAULTS.singleRsiRiskPct,
    maxNotionalPct = DIV_DEFAULTS.singleRsiNotionalCap,
    maxContractsCap = DIV_DEFAULTS.maxContractsCap,
    staticMarginPerContractNtd = null,
    usedAccountMarginNtd = 0,
    maxAccountMarginPct = 0.35,
  } = safeOpts
  const hasLivePriceOpt = Object.prototype.hasOwnProperty.call(safeOpts, "livePrice")
  const livePrice = safeOpts.livePrice
  const n = closedBars.length
  const atr = calcWilderAtr(closedBars, DIV_DEFAULTS.atrLength)
  const rsi = calcWilderRsi(closedBars, DIV_DEFAULTS.rsiLength)
  const latestIdx = n - 1
  const latestBar = latestIdx >= 0 ? closedBars[latestIdx] : null
  const latestAtr = latestIdx >= 0 ? atr[latestIdx] : NaN
  const latestRsi = latestIdx >= 0 ? rsi[latestIdx] : NaN

  if (n < DIV_DEFAULTS.minWarmupBars) {
    return {
      engineId: "rsi60_imm2r",
      name: "60m RSI(14) 底背離 Immediate 2R（多單）",
      timeframe: "60m",
      verdict: "WARMING_UP",
      verdictTitle: `資料暖機中 (${n}/${DIV_DEFAULTS.minWarmupBars} 根 60m K)`,
      verdictDetail: "累積足量 60m 收盤 K 棒後自動啟用背離偵測。",
      closedBarsCount: n,
      latestBar,
      indicators: { rsi14: round2(latestRsi), atr14: round2(latestAtr) },
      signalEvent: null,
      tradePlan: null,
      riskPlan: null,
      recentEvents: [],
    }
  }

  const closeRefPx = latestBar.close
  const livePriceValid = !hasLivePriceOpt || (isValidFiniteNum(livePrice) && Number(livePrice) > 0)
  if (!livePriceValid) {
    const lockReason = `🔒 無效即時報價 livePrice (${String(livePrice)})，鎖定 0 口`
    return {
      engineId: "rsi60_imm2r",
      name: "60m RSI(14) 底背離 Immediate 2R（多單）",
      timeframe: "60m",
      verdict: "RISK_LOCKED",
      verdictTitle: "🔒 風控鎖定（0 口）",
      verdictDetail: lockReason,
      closedBarsCount: n,
      latestBar,
      indicators: { rsi14: round2(latestRsi), atr14: round2(latestAtr) },
      signalEvent: null,
      tradePlan: null,
      riskPlan: {
        ...computeDivergenceRiskPlan({
          entryPrice: closeRefPx,
          stopDist: 1,
          pointValue,
          capitalNtd,
          riskPct,
          maxNotionalPct,
          rtPts,
          maxContractsCap,
          staticMarginPerContractNtd,
          usedAccountMarginNtd,
          maxAccountMarginPct,
          riskStateInvalid: true,
        }),
        lockReason,
      },
      recentEvents: [],
    }
  }

  const events = detectBullishDivergenceEvents(closedBars, rsi, {
    indZoneLow: DIV_DEFAULTS.rsiOversoldZone,
  })
  const latestEv = events.length > 0 ? events[events.length - 1] : null
  const barsSinceLastEv = latestEv ? latestIdx - latestEv.confirmIdx : Infinity

  const refEntry = hasLivePriceOpt ? Number(livePrice) : closeRefPx

  let verdict = "PASS"
  let verdictTitle = "空手觀望 (PASS)"
  let verdictDetail = `最新 60m 收盤 RSI(14) = ${round2(latestRsi) ?? "—"}，未確認新底背離訊號。`
  let signalEvent = null
  let tradePlan = null
  let riskPlan = null
  let rejectReason = null

  // Two-stage sizing (v2): precommit strictly at confirmed bar close; live execution price may ONLY reduce or cancel!
  const buildPlan = (ev, execPx, atrRef) => {
    const slPx = Math.floor(ev.p0Price)
    const closeStopDist = closeRefPx - slPx
    const closeMinRisk = Math.max(DIV_DEFAULTS.minRiskAtrMult * atrRef, DIV_DEFAULTS.rsiMinRiskPct * closeRefPx)
    const closeMaxRisk = DIV_DEFAULTS.maxRiskAtrMult * atrRef
    const validCloseIntent = Number.isFinite(atrRef) && atrRef > 0 && closeStopDist >= closeMinRisk && closeStopDist <= closeMaxRisk
    const closeRp = closeStopDist > 0
      ? computeDivergenceRiskPlan({
          entryPrice: closeRefPx,
          stopDist: closeStopDist,
          pointValue,
          capitalNtd,
          riskPct,
          maxNotionalPct,
          rtPts,
          maxContractsCap,
          staticMarginPerContractNtd,
          usedAccountMarginNtd,
          maxAccountMarginPct,
        })
      : null

    const stopDist = execPx - slPx
    const validExec = validCloseIntent && stopDist > 0 && stopDist <= closeMaxRisk
    const tp = {
      direction: "long",
      intentClosePrice: round2(closeRefPx),
      entryPrice: round2(execPx),
      stopPrice: slPx,
      stopDist: round2(stopDist),
      stopPct: execPx > 0 ? round2((stopDist / execPx) * 100) : null,
      target2RPrice: Math.ceil(execPx + 2.0 * stopDist),
      minRiskPts: round2(closeMinRisk),
      maxRiskPts: round2(closeMaxRisk),
      maxHoldBars: 120,
      validCloseIntent,
      validRisk: validExec,
      latencySensitive: true,
    }
    let rp
    if (validExec) {
      rp = computeDivergenceRiskPlan({
        entryPrice: execPx,
        stopDist,
        pointValue,
        capitalNtd,
        riskPct,
        maxNotionalPct,
        rtPts,
        maxContractsCap,
        staticMarginPerContractNtd,
        usedAccountMarginNtd,
        maxAccountMarginPct,
        precommittedContracts: closeRp ? closeRp.maxContracts : 0,
      })
    } else {
      const invalidReason = !validCloseIntent
        ? `收盤停損距離 ${round2(closeStopDist)} 點超出合理區間 [${round2(closeMinRisk)} ~ ${round2(closeMaxRisk)} 點]，鎖定 0 口`
        : stopDist <= 0
          ? `現價 ${round2(execPx)} 已跌破樞紐停損 ${slPx}，鎖定 0 口`
          : `即時停損距離 ${round2(stopDist)} 點超出上限 ${round2(closeMaxRisk)} 點，鎖定 0 口`
      const baseLocked = computeDivergenceRiskPlan({
        entryPrice: execPx,
        stopDist,
        pointValue,
        capitalNtd,
        riskPct,
        maxNotionalPct,
        rtPts,
        maxContractsCap,
        staticMarginPerContractNtd,
        usedAccountMarginNtd,
        maxAccountMarginPct,
        precommittedContracts: 0,
      })
      rp = {
        ...baseLocked,
        maxContracts: 0,
        riskLocked: true,
        capBinding: "filtered_out",
        lockReason: invalidReason,
        estTotalMarginNtd: 0,
        estTotalMarginPct: 0,
        estTotalNotionalNtd: 0,
        estTotalNotionalPct: 0,
        estTotalRiskNtd: 0,
      }
    }
    return { tp, rp }
  }

  if (latestEv && barsSinceLastEv === 0) {
    const { tp, rp } = buildPlan(latestEv, refEntry, latestAtr)
    signalEvent = latestEv
    tradePlan = tp
    riskPlan = rp
    if (tp.validRisk && rp && !rp.riskLocked) {
      verdict = "LONG_SIGNAL"
      verdictTitle = "🟢 觸發 60m RSI 底背離做多 (Immediate 2R)"
      verdictDetail = `60m 收盤確認 RSI 底背離（${latestEv.p1Bar.label} 低點 ${latestEv.p1Low}/RSI ${round2(latestEv.p1Ind)} → ${latestEv.p2Bar.label} 新低 ${latestEv.p2Low}/RSI ${round2(latestEv.p2Ind)}）。收盤意向 ${tp.intentClosePrice}／執行參考 ${tp.entryPrice}，掛 OCO 停損 ${tp.stopPrice}（${tp.stopDist} 點）與 +2R 停利 ${tp.target2RPrice}，可下 ${rp.maxContracts} 口。⚠️ 延遲敏感：須於收棒後即時處理，逾時切勿跨棒追價。`
    } else if (tp.validRisk && (!rp || rp.riskLocked)) {
      rejectReason = rp?.lockReason || "風險預算或三倉保證金上限鎖定 0 口"
      verdict = "LOCKED_ZERO_LOT"
      verdictTitle = "🔒 60m RSI 背離已確認但風控鎖定 0 口 (LOCKED)"
      verdictDetail = `60m RSI 出現底背離，但${rejectReason}，禁止下單。`
    } else {
      rejectReason = tp.stopDist <= 0
        ? `現價 ${tp.entryPrice} 已跌破樞紐停損 ${tp.stopPrice}`
        : `停損距離 ${tp.stopDist} 點超出合理區間 [${tp.minRiskPts} ~ ${tp.maxRiskPts} 點]`
      verdict = "FILTERED_OUT"
      verdictTitle = "⚪ 背離已確認但未過風控門檻 (FILTERED)"
      verdictDetail = `60m RSI 出現底背離，但${rejectReason}，依回測紀律略過不進場。`
    }
  } else if (latestEv && barsSinceLastEv >= 1 && barsSinceLastEv <= 2 && refEntry > latestEv.p0Price) {
    const { tp, rp } = buildPlan(latestEv, refEntry, latestAtr)
    signalEvent = latestEv
    tradePlan = tp
    riskPlan = rp
    verdict = "RECENT_SETUP"
    verdictTitle = `🟡 近期已確認 60m RSI 底背離（${barsSinceLastEv} 根 60m 前）`
    verdictDetail = `確認於 ${latestEv.confirmBar.label}，樞紐停損 ${Math.floor(latestEv.p0Price)} 尚未跌破；延遲跨棒績效顯著衰減，未進場者勿追價。`
  }

  return {
    engineId: "rsi60_imm2r",
    name: "60m RSI(14) 底背離 Immediate 2R（多單）",
    timeframe: "60m",
    verdict,
    verdictTitle,
    verdictDetail,
    rejectReason,
    closedBarsCount: n,
    latestBar,
    indicators: {
      rsi14: round2(latestRsi),
      atr14: round2(latestAtr),
      minRiskPts: Number.isFinite(latestAtr) ? round2(Math.max(DIV_DEFAULTS.minRiskAtrMult * latestAtr, DIV_DEFAULTS.rsiMinRiskPct * closeRefPx)) : null,
      maxRiskPts: Number.isFinite(latestAtr) ? round2(DIV_DEFAULTS.maxRiskAtrMult * latestAtr) : null,
    },
    signalEvent,
    tradePlan,
    riskPlan,
    recentEvents: events.slice(-6).reverse().map((e) => ({
      confirmTime: e.confirmBar.label,
      p1Time: e.p1Bar.label,
      p1Low: e.p1Low,
      p1Ind: round2(e.p1Ind),
      p2Time: e.p2Bar.label,
      p2Low: e.p2Low,
      p2Ind: round2(e.p2Ind),
      neckline: e.neckline,
    })),
  }
}

// ------------------------------------------------------------------ Engine 2: 30m OBV Neckline_BOS_Trail (Long-Only)
export function evaluateObv30mNecklineBos(closedBars, opts = {}) {
  const safeOpts = opts && typeof opts === "object" ? opts : {}
  const {
    pointValue = 10,
    rtPts = 9.2,
    capitalNtd = DEFAULT_CAPITAL_NTD,
    riskPct = DIV_DEFAULTS.dualObvRiskPct,
    maxNotionalPct = DIV_DEFAULTS.dualObvNotionalCap,
    maxContractsCap = DIV_DEFAULTS.maxContractsCap,
    staticMarginPerContractNtd = null,
    usedAccountMarginNtd = 0,
    maxAccountMarginPct = 0.35,
  } = safeOpts
  const hasLivePriceOpt = Object.prototype.hasOwnProperty.call(safeOpts, "livePrice")
  const livePrice = safeOpts.livePrice
  const n = closedBars.length
  const atr = calcWilderAtr(closedBars, DIV_DEFAULTS.atrLength)
  const obv = calcObv(closedBars)
  const latestIdx = n - 1
  const latestBar = latestIdx >= 0 ? closedBars[latestIdx] : null
  const latestAtr = latestIdx >= 0 ? atr[latestIdx] : NaN
  const latestObv = latestIdx >= 0 ? obv[latestIdx] : NaN

  if (n < DIV_DEFAULTS.minWarmupBars) {
    return {
      engineId: "obv30_bos",
      name: "30m OBV 底背離頸線突破 Trail（多單）",
      timeframe: "30m",
      verdict: "WARMING_UP",
      verdictTitle: `資料暖機中 (${n}/${DIV_DEFAULTS.minWarmupBars} 根 30m K)`,
      verdictDetail: "累積足量 30m 收盤 K 棒後自動啟用 OBV 頸線突破偵測。",
      closedBarsCount: n,
      latestBar,
      indicators: { obv: Math.round(latestObv || 0), atr14: round2(latestAtr) },
      signalEvent: null,
      tradePlan: null,
      riskPlan: null,
      recentEvents: [],
    }
  }

  const livePriceValid = !hasLivePriceOpt || (isValidFiniteNum(livePrice) && Number(livePrice) > 0)
  if (!livePriceValid) {
    const lockReason = `🔒 無效即時報價 livePrice (${String(livePrice)})，鎖定 0 口`
    return {
      engineId: "obv30_bos",
      name: "30m OBV 底背離頸線突破 Trail（多單）",
      timeframe: "30m",
      verdict: "RISK_LOCKED",
      verdictTitle: "🔒 風控鎖定（0 口）",
      verdictDetail: lockReason,
      closedBarsCount: n,
      latestBar,
      indicators: { obv: Math.round(latestObv || 0), atr14: round2(latestAtr) },
      signalEvent: null,
      tradePlan: null,
      riskPlan: {
        ...computeDivergenceRiskPlan({
          entryPrice: latestBar.close,
          stopDist: 1,
          pointValue,
          capitalNtd,
          riskPct,
          maxNotionalPct,
          rtPts,
          maxContractsCap,
          staticMarginPerContractNtd,
          usedAccountMarginNtd,
          maxAccountMarginPct,
          riskStateInvalid: true,
        }),
        lockReason,
      },
      recentEvents: [],
    }
  }

  const events = detectBullishDivergenceEvents(closedBars, obv, { indZoneLow: null })

  // Walk through events strictly causally with EXACT 35-bar expiry (bars confirm+1..confirm+35)
  // and conservative worst-case same-bar dual-touch resolution (open<=SL cancels; high>=trig triggers then checks low<=SL!).
  let activePending = null // { ev, trigPx, slPx, expIdx, precommittedContracts }
  let triggeredOnLatest = null

  const evByConfirm = new Map()
  for (const e of events) evByConfirm.set(e.confirmIdx, e)

  const scanStart = Math.max(0, n - 120)
  for (let i = scanStart; i < n; i++) {
    const b = closedBars[i]
    const aPrev = i > 0 ? atr[i - 1] : NaN
    if (activePending) {
      // Exact 35-bar validity: bars confirm+1 .. confirm+35 are valid; bar confirm+36 (i > expIdx) expires!
      if (i > activePending.expIdx || b.open <= activePending.slPx) {
        activePending = null
      } else if (b.high >= activePending.trigPx) {
        const fillPx = Math.max(b.open, activePending.trigPx)
        const stopDist = fillPx - activePending.slPx
        const minRisk = Math.max(DIV_DEFAULTS.minRiskAtrMult * aPrev, DIV_DEFAULTS.obvMinRiskPct * fillPx)
        const maxRisk = DIV_DEFAULTS.maxRiskAtrMult * aPrev
        const validRisk = Number.isFinite(aPrev) && aPrev > 0 && stopDist >= minRisk && stopDist <= maxRisk
        const sameBarSl = b.low <= activePending.slPx
        if (i === latestIdx && validRisk) {
          triggeredOnLatest = {
            ev: activePending.ev,
            fillPx,
            barClose: b.close,
            closedAboveNeckline: b.close >= activePending.trigPx,
            slPx: activePending.slPx,
            stopDist,
            atrRef: aPrev,
            minRisk,
            maxRisk,
            sameBarSl,
            precommittedContracts: activePending.precommittedContracts,
          }
        }
        activePending = null
      } else if (b.low <= activePending.slPx) {
        activePending = null
      }
    }
    const ev = evByConfirm.get(i)
    if (!activePending && ev && i >= DIV_DEFAULTS.minWarmupBars - 1) {
      const trigPx = Math.ceil(ev.neckline)
      const slPx = Math.floor(ev.p0Price)
      if (b.close < trigPx && trigPx > slPx) {
        const preRp = computeDivergenceRiskPlan({
          entryPrice: trigPx,
          stopDist: trigPx - slPx,
          pointValue,
          capitalNtd,
          riskPct,
          maxNotionalPct,
          rtPts,
          maxContractsCap,
          staticMarginPerContractNtd,
          usedAccountMarginNtd,
          maxAccountMarginPct,
        })
        activePending = {
          ev,
          trigPx,
          slPx,
          expIdx: i + DIV_DEFAULTS.obvBosExpiryBars,
          precommittedContracts: preRp.maxContracts,
        }
      }
    }
  }

  let verdict = "PASS"
  let verdictTitle = "空手觀望 (PASS)"
  let verdictDetail = `目前無待突破之 30m OBV 底背離頸線（近 120 根共偵測 ${events.filter((e) => e.confirmIdx >= scanStart).length} 次背離）。`
  let signalEvent = null
  let tradePlan = null
  let riskPlan = null

  if (triggeredOnLatest) {
    const { ev, fillPx, barClose, closedAboveNeckline, slPx, stopDist, atrRef, minRisk, maxRisk, sameBarSl, precommittedContracts } = triggeredOnLatest
    signalEvent = ev
    tradePlan = {
      direction: "long",
      triggerSemantics: "INTRADAY_STOP_BUY_TOUCH",
      closedAboveNeckline,
      sameBarSl,
      entryPrice: round2(fillPx),
      barClose: round2(barClose),
      necklinePrice: Math.ceil(ev.neckline),
      stopPrice: slPx,
      stopDist: round2(stopDist),
      stopPct: fillPx > 0 ? round2((stopDist / fillPx) * 100) : null,
      trailActivate1R: Math.ceil(fillPx + stopDist),
      trailAtrDist: Math.floor(DIV_DEFAULTS.obvTrailAtrMult * atrRef),
      minRiskPts: round2(minRisk),
      maxRiskPts: round2(maxRisk),
      maxHoldBars: 120,
      validRisk: true,
    }
    riskPlan = computeDivergenceRiskPlan({
      entryPrice: fillPx,
      stopDist,
      pointValue,
      capitalNtd,
      riskPct,
      maxNotionalPct,
      rtPts,
      maxContractsCap,
      staticMarginPerContractNtd,
      usedAccountMarginNtd,
      maxAccountMarginPct,
      precommittedContracts,
    })
    const closeStatus = closedAboveNeckline ? `收盤 ${round2(barClose)} 站上頸線` : `收盤 ${round2(barClose)} 回落於頸線下`
    if (sameBarSl) {
      verdict = "SAME_BAR_STOPPED"
      verdictTitle = "🔴 30m OBV 盤中觸及頸線但同棒反跌觸及停損"
      verdictDetail = `30m 盤中觸及頸線 ${tradePlan.necklinePrice} 觸發預掛 Stop-Buy，但同棒最低跌破停損 ${slPx}（保守計入同棒停損，勿事後補單）。`
      riskPlan = {
        ...riskPlan,
        maxContracts: 0,
        riskLocked: true,
        capBinding: "same_bar_stopped",
        lockReason: `同棒反跌觸及停損 ${slPx}，鎖定 0 口（勿事後補單）`,
        estTotalMarginNtd: 0,
        estTotalMarginPct: 0,
        estTotalNotionalNtd: 0,
        estTotalNotionalPct: 0,
        estTotalRiskNtd: 0,
      }
    } else if (riskPlan.riskLocked) {
      verdict = "LOCKED_ZERO_LOT"
      verdictTitle = "🔒 30m OBV 頸線觸發但風控鎖定 0 口 (LOCKED)"
      verdictDetail = `30m 盤中觸及頸線 ${tradePlan.necklinePrice}（${closeStatus}），但${riskPlan.lockReason}，禁止下單。`
    } else {
      verdict = "LONG_BOS_SIGNAL"
      verdictTitle = "🟢 觸發 30m OBV 預掛頸線突破做多 (Stop-Buy BOS Trail)"
      verdictDetail = `30m 盤中觸及突破 OBV 底背離頸線 ${tradePlan.necklinePrice}（預掛 Stop-Buy 參考成交 ${tradePlan.entryPrice}；${closeStatus}；停損 ${slPx}，距 ${tradePlan.stopDist} 點），可下 ${riskPlan.maxContracts} 口。達 +1R (${tradePlan.trailActivate1R}) 後啟動 1 點取整 2.5×ATR (${tradePlan.trailAtrDist} 點) 移動停利。`
    }
  } else if (activePending) {
    const { ev, trigPx, slPx, expIdx, precommittedContracts } = activePending
    const remBars = Math.max(0, expIdx - latestIdx)
    const stopDist = trigPx - slPx
    const minRisk = Number.isFinite(latestAtr) ? Math.max(DIV_DEFAULTS.minRiskAtrMult * latestAtr, DIV_DEFAULTS.obvMinRiskPct * trigPx) : NaN
    const maxRisk = Number.isFinite(latestAtr) ? DIV_DEFAULTS.maxRiskAtrMult * latestAtr : NaN
    const validRisk = Number.isFinite(latestAtr) && latestAtr > 0 && stopDist >= minRisk && stopDist <= maxRisk
    if (validRisk) {
      signalEvent = ev
      tradePlan = {
        direction: "long",
        triggerSemantics: "PRE_ARMED_STOP_BUY",
        entryPrice: trigPx,
        necklinePrice: trigPx,
        stopPrice: slPx,
        stopDist: round2(stopDist),
        stopPct: trigPx > 0 ? round2((stopDist / trigPx) * 100) : null,
        trailActivate1R: Math.ceil(trigPx + stopDist),
        trailAtrDist: Math.floor(DIV_DEFAULTS.obvTrailAtrMult * latestAtr),
        remainingBars: remBars,
        minRiskPts: round2(minRisk),
        maxRiskPts: round2(maxRisk),
        maxHoldBars: 120,
        validRisk: true,
      }
      riskPlan = computeDivergenceRiskPlan({
        entryPrice: trigPx,
        stopDist,
        pointValue,
        capitalNtd,
        riskPct,
        maxNotionalPct,
        rtPts,
        maxContractsCap,
        staticMarginPerContractNtd,
        usedAccountMarginNtd,
        maxAccountMarginPct,
        precommittedContracts,
      })
      const curPx = hasLivePriceOpt ? Number(livePrice) : latestBar.close
      const distToTrig = round2(trigPx - curPx)
      verdict = riskPlan.riskLocked ? "LOCKED_ZERO_LOT" : "ARMED_BOS_WATCH"
      verdictTitle = riskPlan.riskLocked
        ? `🔒 30m OBV 頸線蓄勢但風控鎖定 0 口（觸發價 ${trigPx}）`
        : `🟡 30m OBV 頸線蓄勢待突破（預掛 Stop-Buy ${trigPx}）`
      verdictDetail = riskPlan.riskLocked
        ? `已確認 30m OBV 底背離，但${riskPlan.lockReason}，暫不預掛。`
        : `已確認 30m OBV 底背離（${ev.p1Bar.label} → ${ev.p2Bar.label}），可預掛限價 Stop-Buy 於頸線 ${trigPx}（距現價 ${distToTrig >= 0 ? `+${distToTrig}` : distToTrig} 點），停損 ${slPx}，口數 ${riskPlan.maxContracts} 口，剩餘有效 ${remBars} 根 30m K。`
    }
  }

  return {
    engineId: "obv30_bos",
    name: "30m OBV 底背離頸線突破 Trail（多單）",
    timeframe: "30m",
    verdict,
    verdictTitle,
    verdictDetail,
    closedBarsCount: n,
    latestBar,
    indicators: {
      obv: Math.round(latestObv || 0),
      atr14: round2(latestAtr),
    },
    signalEvent,
    tradePlan,
    riskPlan,
    recentEvents: events.slice(-6).reverse().map((e) => ({
      confirmTime: e.confirmBar.label,
      p1Time: e.p1Bar.label,
      p1Low: e.p1Low,
      p2Time: e.p2Bar.label,
      p2Low: e.p2Low,
      neckline: e.neckline,
    })),
  }
}

function isValidFiniteNum(v) {
  if (typeof v === "number") return Number.isFinite(v)
  if (typeof v === "string") {
    const s = v.trim()
    if (s === "") return false
    return Number.isFinite(Number(s))
  }
  return false
}

function clonePreservingSpecialNumbers(val) {
  if (val === null || typeof val !== "object") return val
  if (Array.isArray(val)) return val.map(clonePreservingSpecialNumbers)
  const out = {}
  for (const [k, v] of Object.entries(val)) {
    out[k] = clonePreservingSpecialNumbers(v)
  }
  return out
}

// ------------------------------------------------------------------ Persistent KV-Serializable Order/Position State Machine (v5)
export function createEmptyDivergenceState(capitalNtd = DEFAULT_CAPITAL_NTD) {
  return {
    schema: "alert_div_state_v5",
    capitalNtd: Math.floor(capitalNtd),
    basisContract: null,
    rsi60: { pos: null, pending: null, lastProcessedTs: 0, processedSignalIds: [] },
    obv30: { pos: null, armed: null, lastProcessedTs: 0, processedSignalIds: [] },
    fills: [],
  }
}

/**
 * Atomically shift all open/pending/armed price levels by `+rollSpread` when the Panama
 * price series rolls onto a new contract basis, preventing spurious roll-gap TP2R/SL hits.
 */
export function shiftDivergenceStateForRollover(state, rollSpread, newBasisContract = null, { legs = ["rsi60", "obv30"] } = {}) {
  if (!state || !isValidFiniteNum(rollSpread) || Number(rollSpread) === 0) return state
  const sp = Number(rollSpread)
  const shiftObj = (obj, fields) => {
    if (!obj) return
    if (newBasisContract && obj.basisContract && obj.basisContract === newBasisContract) return
    for (const k of fields) {
      if (isValidFiniteNum(obj[k])) {
        obj[k] = round2(Number(obj[k]) + sp)
      }
    }
    if (newBasisContract) obj.basisContract = newBasisContract
  }
  if (legs.includes("rsi60") && state.rsi60) {
    shiftObj(state.rsi60.pos, ["entryPx", "slPx", "tpPx"])
    shiftObj(state.rsi60.pending, ["slPx"])
  }
  if (legs.includes("obv30") && state.obv30) {
    shiftObj(state.obv30.pos, ["entryPx", "slPx", "peakH"])
    shiftObj(state.obv30.armed, ["trigPx", "slPx"])
  }
  if (newBasisContract) state.basisContract = newBasisContract
  return state
}

/**
 * Pure, deterministic KV-serializable state transition for live Worker / shadow ledger:
 * Enforces single-position mutual exclusion per engine, OCO +2R / SL / 1-pt rounded 2.5*ATR trail /
 * 120-bar exit (inclusive of entry bar), exact 35-bar OBV expiry, idempotent signal dedup,
 * rollover basis shifting for open/pending/armed legs, strict fail-closed invalid-input guard,
 * synchronized 3-sleeve (CORE + RSI60 + OBV30) full-reservation margin budget, AND automatic
 * resting-order trimming/cancellation whenever CORE margin rises past <35% headroom.
 */
export function advanceDivergenceStateMachine(prevState, closed60, closed30, {
  pointValue = 10,
  rtPts = 9.2,
  marginRate = 0.07,
  staticMarginPerContractNtd = null,
  coreUsedMarginNtd = 0,
  maxAccountMarginPct = 0.35,
  rsiRiskPct = DIV_DEFAULTS.dualRsiRiskPct,
  rsiNotionalCap = DIV_DEFAULTS.dualRsiNotionalCap,
  obvRiskPct = DIV_DEFAULTS.dualObvRiskPct,
  obvNotionalCap = DIV_DEFAULTS.dualObvNotionalCap,
  riskStateInvalid = false,
  liveRefPrice = null,
} = {}) {
  const st = clonePreservingSpecialNumbers(prevState || createEmptyDivergenceState())
  const invalidRisk =
    Boolean(riskStateInvalid) ||
    !isValidFiniteNum(st.capitalNtd) || Number(st.capitalNtd) <= 0 ||
    !isValidFiniteNum(pointValue) || Number(pointValue) <= 0 ||
    !isValidFiniteNum(rtPts) || Number(rtPts) < 0 ||
    !isValidFiniteNum(marginRate) || Number(marginRate) <= 0 ||
    !isValidFiniteNum(coreUsedMarginNtd) || Number(coreUsedMarginNtd) < 0 ||
    !isValidFiniteNum(maxAccountMarginPct) || Number(maxAccountMarginPct) <= 0 ||
    !isValidFiniteNum(rsiRiskPct) || Number(rsiRiskPct) <= 0 ||
    !isValidFiniteNum(rsiNotionalCap) || Number(rsiNotionalCap) <= 0 ||
    !isValidFiniteNum(obvRiskPct) || Number(obvRiskPct) <= 0 ||
    !isValidFiniteNum(obvNotionalCap) || Number(obvNotionalCap) <= 0 ||
    (staticMarginPerContractNtd !== null && staticMarginPerContractNtd !== undefined && (!isValidFiniteNum(staticMarginPerContractNtd) || Number(staticMarginPerContractNtd) <= 0))

  const cap = isValidFiniteNum(st.capitalNtd) && Number(st.capitalNtd) > 0 ? Number(st.capitalNtd) : DEFAULT_CAPITAL_NTD
  const safeCoreMgn = isValidFiniteNum(coreUsedMarginNtd) && Number(coreUsedMarginNtd) >= 0 ? Number(coreUsedMarginNtd) : 0

  const margin1cAt = (refPx) => {
    const px = isValidFiniteNum(refPx) && Number(refPx) > 0 ? Number(refPx) : 0
    const dyn = Math.ceil(px * pointValue * marginRate - 1e-9)
    return staticMarginPerContractNtd != null && isValidFiniteNum(staticMarginPerContractNtd)
      ? Math.max(dyn, Math.ceil(Number(staticMarginPerContractNtd)))
      : dyn
  }
  const calcLegMargin = (pos, refPx) => {
    if (!pos || !isValidFiniteNum(pos.contracts) || Number(pos.contracts) <= 0) return 0
    return Math.floor(Number(pos.contracts)) * margin1cAt(refPx)
  }

  const actions = []
  const has60 = Array.isArray(closed60) && closed60.length >= DIV_DEFAULTS.minWarmupBars
  const has30 = Array.isArray(closed30) && closed30.length >= DIV_DEFAULTS.minWarmupBars

  const atr60 = has60 ? calcWilderAtr(closed60, DIV_DEFAULTS.atrLength) : []
  const rsi60 = has60 ? calcWilderRsi(closed60, DIV_DEFAULTS.rsiLength) : []
  const evMap60 = has60
    ? new Map(detectBullishDivergenceEvents(closed60, rsi60, { indZoneLow: DIV_DEFAULTS.rsiOversoldZone }).map((e) => [e.confirmIdx, e]))
    : new Map()

  const atr30 = has30 ? calcWilderAtr(closed30, DIV_DEFAULTS.atrLength) : []
  const obv30 = has30 ? calcObv(closed30) : []
  const evMap30 = has30
    ? new Map(detectBullishDivergenceEvents(closed30, obv30, { indZoneLow: null }).map((e) => [e.confirmIdx, e]))
    : new Map()

  // Build ONE unified strictly chronological timeline sorted by exact bar CLOSE timestamp (b.ts + tfMin*60_000)!
  const timeline = []
  if (has30) {
    for (let i = 0; i < closed30.length; i++) {
      if (closed30[i].ts > st.obv30.lastProcessedTs) {
        timeline.push({ closeTs: closed30[i].ts + 30 * 60_000, kind: "obv30", kindOrder: 0, idx: i })
      }
    }
  }
  if (has60) {
    for (let i = 0; i < closed60.length; i++) {
      if (closed60[i].ts > st.rsi60.lastProcessedTs) {
        timeline.push({ closeTs: closed60[i].ts + 60 * 60_000, kind: "rsi60", kindOrder: 1, idx: i })
      }
    }
  }
  timeline.sort((a, b) => (a.closeTs !== b.closeTs ? a.closeTs - b.closeTs : a.kindOrder - b.kindOrder))

  for (const step of timeline) {
    const i = step.idx
    if (step.kind === "rsi60") {
      const b = closed60[i]
      const barBasis = b.panamaBasisContract || b.contract || null
      // Shift open/pending RSI leg if crossing an unshifted rollover seam!
      if (b.rollFlag && isValidFiniteNum(b.rollSpread) && Number(b.rollSpread) !== 0) {
        shiftDivergenceStateForRollover(st, Number(b.rollSpread), barBasis, { legs: ["rsi60"] })
      }

      if (!st.rsi60.pos && st.rsi60.pending) {
        const pend = st.rsi60.pending
        const hasValidPendContracts = isValidFiniteNum(pend.contracts) && Math.floor(Number(pend.contracts)) > 0
        const hasValidPendParams = isValidFiniteNum(pend.slPx) && isValidFiniteNum(pend.atrRef) && Number(pend.atrRef) > 0
        if (!hasValidPendContracts || !hasValidPendParams) {
          actions.push({
            engine: "rsi60",
            type: "RESTING_ORDER_CANCELLED_INVALID",
            signalId: pend.signalId || null,
            prevContracts: 0,
            newContracts: 0,
            reason: `既有 RSI60 待進場掛單缺少或無效欄位 (contracts=${String(pend.contracts)})，Fail-Closed 撤銷不進場`,
          })
        } else {
          const entryPx = b.open
          const sd = entryPx - Number(pend.slPx)
          if (!invalidRisk && sd > 0 && sd <= DIV_DEFAULTS.maxRiskAtrMult * Number(pend.atrRef)) {
            const usedM = Math.ceil(safeCoreMgn) + calcLegMargin(st.obv30.pos, entryPx) + calcLegMargin(st.obv30.armed, entryPx)
            const rp = computeDivergenceRiskPlan({
              entryPrice: entryPx, stopDist: sd, pointValue, capitalNtd: cap,
              riskPct: rsiRiskPct, maxNotionalPct: rsiNotionalCap, rtPts, marginRate,
              staticMarginPerContractNtd, usedAccountMarginNtd: usedM, maxAccountMarginPct,
              precommittedContracts: Math.floor(Number(pend.contracts)),
              riskStateInvalid: invalidRisk,
            })
            if (rp.maxContracts > 0) {
              st.rsi60.pos = {
                signalId: pend.signalId, entryTs: b.ts, entryPx, slPx: Number(pend.slPx),
                tpPx: Math.ceil(entryPx + 2.0 * sd), contracts: rp.maxContracts, barsHeld: 0,
                basisContract: barBasis,
              }
              actions.push({ engine: "rsi60", type: "ENTRY", signalId: pend.signalId, ts: b.ts, entryPx, contracts: rp.maxContracts })
            }
          }
        }
        st.rsi60.pending = null
      }

      if (st.rsi60.pos) {
        const p = st.rsi60.pos
        p.barsHeld += 1
        let exitPx = null
        let reason = null
        if (b.open <= p.slPx) { exitPx = b.open; reason = "SL_GAP" }
        else if (b.open >= p.tpPx) { exitPx = b.open; reason = "TP2R_GAP" }
        else if (b.low <= p.slPx) { exitPx = p.slPx; reason = "SL" }
        else if (b.high >= p.tpPx) { exitPx = p.tpPx; reason = "TP2R" }
        else if (p.barsHeld >= 120) { exitPx = b.close; reason = "TIME_120" }
        if (exitPx != null) {
          const net = (exitPx - p.entryPx) * pointValue * p.contracts - rtPts * pointValue * p.contracts
          st.fills.push({ engine: "rsi60", signalId: p.signalId, entryTs: p.entryTs, exitTs: b.ts, entryPx: p.entryPx, exitPx, contracts: p.contracts, netNtd: round2(net), reason })
          actions.push({ engine: "rsi60", type: "EXIT", signalId: p.signalId, ts: b.ts, exitPx, reason, netNtd: round2(net) })
          st.rsi60.pos = null
        }
      }

      const ev = evMap60.get(i)
      if (!invalidRisk && !st.rsi60.pos && !st.rsi60.pending && ev && i >= DIV_DEFAULTS.minWarmupBars - 1 && Number.isFinite(atr60[i]) && atr60[i] > 0) {
        const sigId = `rsi60_${b.ts}`
        if (!st.rsi60.processedSignalIds.includes(sigId)) {
          const slPx = Math.floor(ev.p0Price)
          const estSd = b.close - slPx
          const minR = Math.max(DIV_DEFAULTS.minRiskAtrMult * atr60[i], DIV_DEFAULTS.rsiMinRiskPct * b.close)
          const maxR = DIV_DEFAULTS.maxRiskAtrMult * atr60[i]
          if (estSd >= minR && estSd <= maxR) {
            const usedM = Math.ceil(safeCoreMgn) + calcLegMargin(st.obv30.pos, b.close) + calcLegMargin(st.obv30.armed, b.close)
            const rp = computeDivergenceRiskPlan({
              entryPrice: b.close, stopDist: estSd, pointValue, capitalNtd: cap,
              riskPct: rsiRiskPct, maxNotionalPct: rsiNotionalCap, rtPts, marginRate,
              staticMarginPerContractNtd, usedAccountMarginNtd: usedM, maxAccountMarginPct,
              riskStateInvalid: invalidRisk,
            })
            if (rp.maxContracts > 0) {
              st.rsi60.pending = { signalId: sigId, slPx, atrRef: atr60[i], contracts: rp.maxContracts, basisContract: barBasis }
              st.rsi60.processedSignalIds = [...st.rsi60.processedSignalIds.slice(-99), sigId]
              actions.push({ engine: "rsi60", type: "SIGNAL_PENDING", signalId: sigId, ts: b.ts, entryEstPx: b.close, slPx, contracts: rp.maxContracts })
            }
          }
        }
      }
      st.rsi60.lastProcessedTs = b.ts
    } else {
      const b = closed30[i]
      const barBasis = b.panamaBasisContract || b.contract || null
      if (b.rollFlag && isValidFiniteNum(b.rollSpread) && Number(b.rollSpread) !== 0) {
        shiftDivergenceStateForRollover(st, Number(b.rollSpread), barBasis, { legs: ["obv30"] })
      }
      const aPrev = i > 0 ? atr30[i - 1] : NaN

      if (!st.obv30.pos && st.obv30.armed) {
        const arm = st.obv30.armed
        const hasValidArmContracts = isValidFiniteNum(arm.contracts) && Math.floor(Number(arm.contracts)) > 0
        const hasValidArmPrices = isValidFiniteNum(arm.trigPx) && isValidFiniteNum(arm.slPx) && Number(arm.trigPx) > Number(arm.slPx)
        if (!hasValidArmContracts || !hasValidArmPrices) {
          st.obv30.armed = null
          actions.push({
            engine: "obv30",
            type: "RESTING_ORDER_CANCELLED_INVALID",
            signalId: arm.signalId || null,
            prevContracts: 0,
            newContracts: 0,
            reason: `既有 OBV30 預掛單缺少或無效欄位 (contracts=${String(arm.contracts)})，Fail-Closed 撤銷不進場`,
          })
        } else {
          arm.barsWaited = (isValidFiniteNum(arm.barsWaited) ? Math.floor(Number(arm.barsWaited)) : 0) + 1
          const armTrigPx = Number(arm.trigPx)
          const armSlPx = Number(arm.slPx)
          if (arm.barsWaited > DIV_DEFAULTS.obvBosExpiryBars || b.open <= armSlPx) {
            st.obv30.armed = null
          } else if (b.high >= armTrigPx) {
            const fillPx = Math.max(b.open, armTrigPx)
            const sd = fillPx - armSlPx
            const minR = Math.max(DIV_DEFAULTS.minRiskAtrMult * aPrev, DIV_DEFAULTS.obvMinRiskPct * fillPx)
            const maxR = DIV_DEFAULTS.maxRiskAtrMult * aPrev
            if (!invalidRisk && Number.isFinite(aPrev) && aPrev > 0 && sd >= minR && sd <= maxR) {
              const usedM = Math.ceil(safeCoreMgn) + calcLegMargin(st.rsi60.pos, fillPx) + calcLegMargin(st.rsi60.pending, fillPx)
              const rp = computeDivergenceRiskPlan({
                entryPrice: fillPx, stopDist: sd, pointValue, capitalNtd: cap,
                riskPct: obvRiskPct, maxNotionalPct: obvNotionalCap, rtPts, marginRate,
                staticMarginPerContractNtd, usedAccountMarginNtd: usedM, maxAccountMarginPct,
                precommittedContracts: Math.floor(Number(arm.contracts)),
                riskStateInvalid: invalidRisk,
              })
              if (rp.maxContracts > 0) {
                st.obv30.pos = {
                  signalId: arm.signalId, entryTs: b.ts, entryPx: fillPx, slPx: armSlPx,
                  initSd: sd, trailActive: false, peakH: b.high, contracts: rp.maxContracts, barsHeld: 0,
                  basisContract: barBasis,
                }
                actions.push({ engine: "obv30", type: "ENTRY", signalId: arm.signalId, ts: b.ts, entryPx: fillPx, contracts: rp.maxContracts })
              }
            }
            st.obv30.armed = null
          } else if (b.low <= armSlPx) {
            st.obv30.armed = null
          }
        }
      }

      if (st.obv30.pos) {
        const p = st.obv30.pos
        p.barsHeld += 1
        let exitPx = null
        let reason = null
        if (p.barsHeld === 1) {
          if (b.low <= p.slPx) { exitPx = p.slPx; reason = "SAME_BAR_SL" }
        } else {
          if (b.open <= p.slPx) { exitPx = b.open; reason = p.trailActive ? "TRAIL_GAP" : "SL_GAP" }
          else if (b.low <= p.slPx) { exitPx = p.slPx; reason = p.trailActive ? "TRAIL" : "SL" }
          else if (p.barsHeld >= 120) { exitPx = b.close; reason = "TIME_120" }
        }
        if (exitPx != null) {
          const net = (exitPx - p.entryPx) * pointValue * p.contracts - rtPts * pointValue * p.contracts
          st.fills.push({ engine: "obv30", signalId: p.signalId, entryTs: p.entryTs, exitTs: b.ts, entryPx: p.entryPx, exitPx, contracts: p.contracts, netNtd: round2(net), reason })
          actions.push({ engine: "obv30", type: "EXIT", signalId: p.signalId, ts: b.ts, exitPx, reason, netNtd: round2(net) })
          st.obv30.pos = null
        } else {
          p.peakH = Math.max(p.peakH, b.high)
          if (!p.trailActive && p.peakH >= p.entryPx + p.initSd) p.trailActive = true
          if (p.trailActive && Number.isFinite(atr30[i]) && atr30[i] > 0) {
            const candSl = Math.floor(p.peakH - DIV_DEFAULTS.obvTrailAtrMult * atr30[i])
            if (candSl > p.slPx) p.slPx = candSl
          }
        }
      }

      const ev = evMap30.get(i)
      if (!invalidRisk && !st.obv30.pos && !st.obv30.armed && ev && i >= DIV_DEFAULTS.minWarmupBars - 1) {
        const sigId = `obv30_${b.ts}`
        const trigPx = Math.ceil(ev.neckline)
        const slPx = Math.floor(ev.p0Price)
        if (!st.obv30.processedSignalIds.includes(sigId) && b.close < trigPx && trigPx > slPx) {
          const usedM = Math.ceil(safeCoreMgn) + calcLegMargin(st.rsi60.pos, trigPx) + calcLegMargin(st.rsi60.pending, trigPx)
          const rp = computeDivergenceRiskPlan({
            entryPrice: trigPx, stopDist: trigPx - slPx, pointValue, capitalNtd: cap,
            riskPct: obvRiskPct, maxNotionalPct: obvNotionalCap, rtPts, marginRate,
            staticMarginPerContractNtd, usedAccountMarginNtd: usedM, maxAccountMarginPct,
            riskStateInvalid: invalidRisk,
          })
          if (rp.maxContracts > 0) {
            st.obv30.armed = { signalId: sigId, trigPx, slPx, contracts: rp.maxContracts, barsWaited: 0, basisContract: barBasis }
            st.obv30.processedSignalIds = [...st.obv30.processedSignalIds.slice(-99), sigId]
            actions.push({ engine: "obv30", type: "SIGNAL_ARMED", signalId: sigId, ts: b.ts, trigPx, slPx, contracts: rp.maxContracts })
          }
        }
      }
      st.obv30.lastProcessedTs = b.ts
    }
  }

  // Enforce strict <maxAccountMarginPct 3-sleeve reservation ceiling on ALL existing resting orders!
  // If CORE margin rises (e.g. to 455k) or riskStateInvalid becomes true, immediately trim or cancel
  // resting pending/armed reservations so total exposure (filled + resting) stays strictly < 35%.
  const latestRefPx =
    (isValidFiniteNum(liveRefPrice) && Number(liveRefPrice) > 0 && Number(liveRefPrice)) ||
    (has30 && closed30[closed30.length - 1]?.close) ||
    (has60 && closed60[closed60.length - 1]?.close) ||
    0
  const m1Now = margin1cAt(latestRefPx)
  const maxAcctMgnNow = Math.floor(cap * (isValidFiniteNum(maxAccountMarginPct) ? Number(maxAccountMarginPct) : 0.35) + 1e-9)
  let usedCommitted = Math.ceil(safeCoreMgn) + calcLegMargin(st.rsi60.pos, latestRefPx) + calcLegMargin(st.obv30.pos, latestRefPx)

  const enforceRestingSlot = (engineName, slotKey) => {
    const slot = st[engineName]?.[slotKey]
    if (!slot) return
    const prevC = isValidFiniteNum(slot.contracts) ? Math.floor(Number(slot.contracts)) : 0
    if (invalidRisk || prevC <= 0 || m1Now <= 0) {
      st[engineName][slotKey] = null
      actions.push({
        engine: engineName,
        type: "RESTING_ORDER_CANCELLED_MARGIN",
        signalId: slot.signalId || null,
        prevContracts: prevC,
        newContracts: 0,
        reason: invalidRisk ? "風控狀態無效，撤銷既有掛單" : "無效預鎖口數，撤銷既有掛單",
      })
      return
    }
    let allowedC = 0
    if (usedCommitted < maxAcctMgnNow) {
      allowedC = Math.min(prevC, Math.floor((maxAcctMgnNow - usedCommitted) / m1Now))
      while (allowedC > 0 && usedCommitted + allowedC * m1Now >= maxAcctMgnNow) {
        allowedC -= 1
      }
    }
    if (allowedC <= 0) {
      st[engineName][slotKey] = null
      actions.push({
        engine: engineName,
        type: "RESTING_ORDER_CANCELLED_MARGIN",
        signalId: slot.signalId || null,
        prevContracts: prevC,
        newContracts: 0,
        reason: `CORE/持倉保證金已占 NT$${usedCommitted.toLocaleString()}，剩餘額度不足單口 NT$${m1Now.toLocaleString()}，撤銷既有 ${prevC} 口掛單`,
      })
    } else if (allowedC < prevC) {
      slot.contracts = allowedC
      usedCommitted += allowedC * m1Now
      actions.push({
        engine: engineName,
        type: "RESTING_ORDER_TRIMMED_MARGIN",
        signalId: slot.signalId || null,
        prevContracts: prevC,
        newContracts: allowedC,
        reason: `CORE/持倉保證金上升，既有掛單由 ${prevC} 口縮減為 ${allowedC} 口（嚴守 <35%）`,
      })
    } else {
      usedCommitted += prevC * m1Now
    }
  }

  enforceRestingSlot("rsi60", "pending")
  enforceRestingSlot("obv30", "armed")

  return { state: st, actions }
}

// ------------------------------------------------------------------ Live Market Loader + Rolling History Manager
export async function loadDivergenceMarketBars(market = "tmf", { storedState = null, nowMs = Date.now() } = {}) {
  const mkt = DIV_PRODUCTS[String(market || "tmf").toLowerCase()] ?? DIV_PRODUCTS.tmf
  const cid = mkt.cid

  const [dayList, nightList] = await Promise.all([
    fetchTaifexQuoteList("0", cid),
    fetchTaifexQuoteList("1", cid),
  ])
  const dayFront = pickFrontMonthContract(dayList, cid, "-F")
  const nightFront = pickFrontMonthContract(nightList, cid, "-M")
  if (!dayFront && !nightFront) {
    throw new Error(`無法取得期交所 ${cid} 即時合約報價`)
  }
  const [dayChart, nightChart] = await Promise.all([
    dayFront ? fetchTaifexChart1M(dayFront.SymbolID) : Promise.resolve({ quote: {}, ticks: [] }),
    nightFront ? fetchTaifexChart1M(nightFront.SymbolID) : Promise.resolve({ quote: {}, ticks: [] }),
  ])

  const dayDate = String(dayChart.quote?.CDate || dayFront?.CDate || "")
  const nightDate = String(nightChart.quote?.CDate || nightFront?.CDate || "")
  const refYear = Number((dayDate || nightDate || "2026").slice(0, 4)) || 2026
  const dayContract = parseContractMonthFromSymbol(dayFront?.SymbolID, refYear) || SEED_CONTRACT
  const nightContract = parseContractMonthFromSymbol(nightFront?.SymbolID, refYear) || dayContract

  const fresh60 = [
    ...(dayDate && dayChart.ticks.length ? resampleTaifexTicksToBars(dayChart.ticks, dayDate, false, 60, dayContract) : []),
    ...(nightDate && nightChart.ticks.length ? resampleTaifexTicksToBars(nightChart.ticks, nightDate, true, 60, nightContract) : []),
  ].sort((a, b) => a.ts - b.ts)

  const fresh30 = [
    ...(dayDate && dayChart.ticks.length ? resampleTaifexTicksToBars(dayChart.ticks, dayDate, false, 30, dayContract) : []),
    ...(nightDate && nightChart.ticks.length ? resampleTaifexTicksToBars(nightChart.ticks, nightDate, true, 30, nightContract) : []),
  ].sort((a, b) => a.ts - b.ts)

  const storedContract = storedState?.contract || SEED_CONTRACT
  const usingSeed60 = !storedState?.bars60m?.length
  const usingSeed30 = !storedState?.bars30m?.length
  const base60 = usingSeed60
    ? unpackSeedBars(SEED_BARS_60M, SEED_CONTRACT)
    : unpackSeedBars(storedState.bars60m, storedContract)
  const base30 = usingSeed30
    ? unpackSeedBars(SEED_BARS_30M, SEED_CONTRACT)
    : unpackSeedBars(storedState.bars30m, storedContract)

  if (mkt.cid !== "TMF") {
    const scaleSeedVol = (seedArr, freshArr) => {
      const fVols = freshArr.map((b) => b.volume).filter((v) => v > 0)
      const sVols = seedArr.slice(-20).map((b) => b.volume).filter((v) => v > 0)
      if (!fVols.length || !sVols.length) return
      const fMed = fVols.sort((a, b) => a - b)[Math.floor(fVols.length / 2)]
      const sMed = sVols.sort((a, b) => a - b)[Math.floor(sVols.length / 2)]
      if (sMed > 0 && fMed > 0) {
        const ratio = fMed / sMed
        for (const b of seedArr) b.volume = Math.max(0, Math.round(b.volume * ratio))
      }
    }
    if (usingSeed60) scaleSeedVol(base60, fresh60)
    if (usingSeed30) scaleSeedVol(base30, fresh30)
  }

  const merged60 = mergeBarsWithPanama(base60, fresh60, { maxBars: DIV_DEFAULTS.maxBars60m })
  const merged30 = mergeBarsWithPanama(base30, fresh30, { maxBars: DIV_DEFAULTS.maxBars30m })

  const latestFresh = fresh30[fresh30.length - 1] || fresh60[fresh60.length - 1]
  const isNightLatest = latestFresh?.session === "night"
  const activeQuote = isNightLatest ? (nightFront || dayFront) : (dayFront || nightFront)
  const activeContract = isNightLatest ? nightContract : dayContract
  const lastPrice = parseNum(activeQuote?.CLastPrice) || latestFresh?.close || merged30.bars[merged30.bars.length - 1]?.close || 0
  const refPrice = parseNum(activeQuote?.CRefPrice) || lastPrice
  const diff = Number((lastPrice - refPrice).toFixed(2))
  const diffRate = refPrice > 0 ? Number(((diff / refPrice) * 100).toFixed(2)) : 0

  return {
    market: {
      id: String(market || "tmf").toLowerCase(),
      cid,
      symbol: activeQuote?.SymbolID ?? cid,
      displayName: `${activeQuote?.DispCName ?? mkt.label} (${activeQuote?.SymbolID ?? cid})`,
      pointValue: mkt.pointValue,
      rtPts: mkt.rtPts,
      contractMonth: activeContract,
    },
    liveQuote: {
      lastPrice,
      refPrice,
      diff,
      diffRate,
      activeSession: isNightLatest ? "夜盤 (盤後)" : "日盤 (一般)",
      quoteDate: isNightLatest ? nightDate : dayDate,
      quoteTime: activeQuote?.CTime ?? "",
    },
    bars60m: merged60.bars,
    bars30m: merged30.bars,
    rollover: {
      rolled60m: merged60.rolled,
      rollSpread60m: merged60.rollSpread,
      rolled30m: merged30.rolled,
      rollSpread30m: merged30.rollSpread,
    },
    nextStoredState: {
      contract: activeContract,
      updatedAt: formatTaipeiTs(nowMs).iso,
      bars60m: packBarsForStorage(merged60.bars, DIV_DEFAULTS.maxBars60m),
      bars30m: packBarsForStorage(merged30.bars, DIV_DEFAULTS.maxBars30m),
    },
  }
}

export function parseEnabledEngines(raw = "rsi60,obv30") {
  const tokens = String(raw || "rsi60,obv30")
    .toLowerCase()
    .split(/[\s,;|+]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const hasRsi = tokens.some((t) => t === "all" || t === "both" || t.includes("rsi"))
  const hasObv = tokens.some((t) => t === "all" || t === "both" || t.includes("obv"))
  if (!hasRsi && !hasObv) return { rsi60: true, obv30: true }
  return { rsi60: hasRsi, obv30: hasObv }
}

export async function runDivergenceScan(opts = {}) {
  const market = String(opts.market || "tmf").toLowerCase()
  const nowMs = opts.nowMs ?? Date.now()
  const enginesCfg = parseEnabledEngines(opts.engines || "rsi60,obv30")
  const isDualMode = enginesCfg.rsi60 && enginesCfg.obv30

  // STRICT FAIL-CLOSED validation on caller-provided risk inputs:
  // If ANY risk field is explicitly passed as NaN / Infinity / negative / empty, NEVER fall back to 0!
  const invalidReasons = []
  if (opts.riskStateInvalid) {
    invalidReasons.push(opts.riskLockReason || "上游風控狀態無效或過期 (Fail-Closed)")
  }
  const hasCoreOpt = opts.coreUsedMarginNtd !== undefined || opts.usedAccountMarginNtd !== undefined
  const rawCoreOpt = opts.coreUsedMarginNtd !== undefined ? opts.coreUsedMarginNtd : opts.usedAccountMarginNtd
  if (hasCoreOpt && (!isValidFiniteNum(rawCoreOpt) || Number(rawCoreOpt) < 0)) {
    invalidReasons.push(`無效 CORE 已用保證金 (${String(rawCoreOpt)})`)
  }
  if (opts.capitalNtd !== undefined && (!isValidFiniteNum(opts.capitalNtd) || Number(opts.capitalNtd) <= 0)) {
    invalidReasons.push(`無效帳戶本金 (${String(opts.capitalNtd)})`)
  }
  if (opts.staticMarginPerContractNtd !== undefined && opts.staticMarginPerContractNtd !== null && (!isValidFiniteNum(opts.staticMarginPerContractNtd) || Number(opts.staticMarginPerContractNtd) <= 0)) {
    invalidReasons.push(`無效靜態每口保證金 (${String(opts.staticMarginPerContractNtd)})`)
  }
  if (opts.maxAccountMarginPct !== undefined && (!isValidFiniteNum(opts.maxAccountMarginPct) || Number(opts.maxAccountMarginPct) <= 0)) {
    invalidReasons.push(`無效帳戶保證金上限 (${String(opts.maxAccountMarginPct)})`)
  }
  if (opts.rsiRiskPct !== undefined && (!isValidFiniteNum(opts.rsiRiskPct) || Number(opts.rsiRiskPct) <= 0)) {
    invalidReasons.push(`無效 RSI 單筆風險比例 (${String(opts.rsiRiskPct)})`)
  }
  if (opts.rsiNotionalCap !== undefined && (!isValidFiniteNum(opts.rsiNotionalCap) || Number(opts.rsiNotionalCap) <= 0)) {
    invalidReasons.push(`無效 RSI 名目上限 (${String(opts.rsiNotionalCap)})`)
  }
  if (opts.obvRiskPct !== undefined && (!isValidFiniteNum(opts.obvRiskPct) || Number(opts.obvRiskPct) <= 0)) {
    invalidReasons.push(`無效 OBV 單筆風險比例 (${String(opts.obvRiskPct)})`)
  }
  if (opts.obvNotionalCap !== undefined && (!isValidFiniteNum(opts.obvNotionalCap) || Number(opts.obvNotionalCap) <= 0)) {
    invalidReasons.push(`無效 OBV 名目上限 (${String(opts.obvNotionalCap)})`)
  }
  if (opts.maxContractsCap !== undefined && (!isValidFiniteNum(opts.maxContractsCap) || Number(opts.maxContractsCap) <= 0)) {
    invalidReasons.push(`無效最大口數上限 (${String(opts.maxContractsCap)})`)
  }
  if (opts.marginRate !== undefined && (!isValidFiniteNum(opts.marginRate) || Number(opts.marginRate) <= 0)) {
    invalidReasons.push(`無效保證金比例 (${String(opts.marginRate)})`)
  }

  const envCap = Number(globalThis.process?.env?.ACCOUNT_CAPITAL_NTD)
  const capitalNtd = isValidFiniteNum(opts.capitalNtd) && Number(opts.capitalNtd) > 0
    ? Number(opts.capitalNtd)
    : Number.isFinite(envCap) && envCap > 0
      ? envCap
      : DEFAULT_CAPITAL_NTD

  const rsiRiskPct = isValidFiniteNum(opts.rsiRiskPct) && Number(opts.rsiRiskPct) > 0
    ? Number(opts.rsiRiskPct)
    : isDualMode
      ? DIV_DEFAULTS.dualRsiRiskPct
      : DIV_DEFAULTS.singleRsiRiskPct
  const rsiNotionalCap = isValidFiniteNum(opts.rsiNotionalCap) && Number(opts.rsiNotionalCap) > 0
    ? Number(opts.rsiNotionalCap)
    : isDualMode
      ? DIV_DEFAULTS.dualRsiNotionalCap
      : DIV_DEFAULTS.singleRsiNotionalCap
  const obvRiskPct = isValidFiniteNum(opts.obvRiskPct) && Number(opts.obvRiskPct) > 0
    ? Number(opts.obvRiskPct)
    : DIV_DEFAULTS.dualObvRiskPct
  const obvNotionalCap = isValidFiniteNum(opts.obvNotionalCap) && Number(opts.obvNotionalCap) > 0
    ? Number(opts.obvNotionalCap)
    : DIV_DEFAULTS.dualObvNotionalCap

  const staticMarginPerContractNtd =
    opts.staticMarginPerContractNtd != null && isValidFiniteNum(opts.staticMarginPerContractNtd) && Number(opts.staticMarginPerContractNtd) > 0
      ? Number(opts.staticMarginPerContractNtd)
      : null
  const coreUsedMarginNtd =
    hasCoreOpt && isValidFiniteNum(rawCoreOpt) && Number(rawCoreOpt) >= 0
      ? Number(rawCoreOpt)
      : 0
  const maxAccountMarginPct =
    isValidFiniteNum(opts.maxAccountMarginPct) && Number(opts.maxAccountMarginPct) > 0
      ? Number(opts.maxAccountMarginPct)
      : 0.35

  const loaded = opts.preloadedBars
    ? opts.preloadedBars
    : await loadDivergenceMarketBars(market, {
        storedState: opts.storedState || null,
        nowMs,
      })

  // B4: STRICT FAIL-CLOSED validation on liveQuote.lastPrice (NEVER silently fall back to bar close!)
  const rawLiveLastPx = loaded?.liveQuote?.lastPrice
  if (!isValidFiniteNum(rawLiveLastPx) || Number(rawLiveLastPx) <= 0) {
    invalidReasons.push(`無效即時報價 lastPrice (${String(rawLiveLastPx)})`)
  }

  const riskStateInvalid = invalidReasons.length > 0
  const riskLockReason = riskStateInvalid ? `🔒 ${invalidReasons.join("；")}，鎖定 0 口` : null

  const { closed: closed60, forming: forming60 } = splitClosedBars(loaded.bars60m, 60, nowMs)
  const { closed: closed30, forming: forming30 } = splitClosedBars(loaded.bars30m, 30, nowMs)

  // Advance persistent KV-serializable state machine FIRST (shifting price levels across rollovers!)
  const prevDivState = clonePreservingSpecialNumbers(opts.storedState?.divState || createEmptyDivergenceState(capitalNtd))
  prevDivState.capitalNtd = Math.floor(capitalNtd)
  const targetBasis = loaded.market?.contractMonth || null
  if (loaded.rollover?.rolled60m && isValidFiniteNum(loaded.rollover?.rollSpread60m) && Number(loaded.rollover.rollSpread60m) !== 0) {
    shiftDivergenceStateForRollover(prevDivState, Number(loaded.rollover.rollSpread60m), targetBasis, { legs: ["rsi60"] })
  }
  if (loaded.rollover?.rolled30m && isValidFiniteNum(loaded.rollover?.rollSpread30m) && Number(loaded.rollover.rollSpread30m) !== 0) {
    shiftDivergenceStateForRollover(prevDivState, Number(loaded.rollover.rollSpread30m), targetBasis, { legs: ["obv30"] })
  }

  const sm = advanceDivergenceStateMachine(prevDivState, closed60, closed30, {
    pointValue: loaded.market.pointValue,
    rtPts: loaded.market.rtPts,
    staticMarginPerContractNtd,
    coreUsedMarginNtd,
    maxAccountMarginPct,
    rsiRiskPct,
    rsiNotionalCap,
    obvRiskPct,
    obvNotionalCap,
    riskStateInvalid,
    liveRefPrice: loaded.liveQuote?.lastPrice,
  })

  const refPx =
    (isValidFiniteNum(rawLiveLastPx) && Number(rawLiveLastPx) > 0 && Number(rawLiveLastPx)) ||
    closed30[closed30.length - 1]?.close ||
    closed60[closed60.length - 1]?.close ||
    0
  const calcPosMgn = (pos) => {
    if (!pos || !isValidFiniteNum(pos.contracts) || Number(pos.contracts) <= 0) return 0
    const dyn = Math.ceil(refPx * loaded.market.pointValue * 0.07 - 1e-9)
    const m1 = staticMarginPerContractNtd != null ? Math.max(dyn, Math.ceil(staticMarginPerContractNtd)) : dyn
    return Math.floor(Number(pos.contracts)) * m1
  }
  // Full 3-sleeve margin accounting INCLUDING same-leg existing position + cross-leg positions & reservations!
  const totalUsedMarginAllLegs =
    Math.ceil(coreUsedMarginNtd) +
    calcPosMgn(sm.state.rsi60.pos) +
    calcPosMgn(sm.state.rsi60.pending) +
    calcPosMgn(sm.state.obv30.pos) +
    calcPosMgn(sm.state.obv30.armed)
  const usedMarginForRsi = Math.ceil(coreUsedMarginNtd) + calcPosMgn(sm.state.rsi60.pos) + calcPosMgn(sm.state.obv30.pos) + calcPosMgn(sm.state.obv30.armed)
  const usedMarginForObv = Math.ceil(coreUsedMarginNtd) + calcPosMgn(sm.state.obv30.pos) + calcPosMgn(sm.state.rsi60.pos) + calcPosMgn(sm.state.rsi60.pending)

  const rsi60 = enginesCfg.rsi60
    ? evaluateRsi60mImmediate2R(closed60, {
        livePrice: rawLiveLastPx,
        pointValue: loaded.market.pointValue,
        rtPts: loaded.market.rtPts,
        capitalNtd,
        riskPct: rsiRiskPct,
        maxNotionalPct: rsiNotionalCap,
        staticMarginPerContractNtd,
        usedAccountMarginNtd: usedMarginForRsi,
        maxAccountMarginPct,
      })
    : null

  const obv30 = enginesCfg.obv30
    ? evaluateObv30mNecklineBos(closed30, {
        livePrice: rawLiveLastPx,
        pointValue: loaded.market.pointValue,
        rtPts: loaded.market.rtPts,
        capitalNtd,
        riskPct: obvRiskPct,
        maxNotionalPct: obvNotionalCap,
        staticMarginPerContractNtd,
        usedAccountMarginNtd: usedMarginForObv,
        maxAccountMarginPct,
      })
    : null

  // Single Source of Truth: reconcile evaluator verdicts & contracts strictly with State Machine AND live risk!
  const latest60Ts = closed60.length ? closed60[closed60.length - 1].ts : 0
  const latest30Ts = closed30.length ? closed30[closed30.length - 1].ts : 0
  let rsiApprovedAction =
    !riskStateInvalid
      ? sm.actions.find(
          (a) => a.engine === "rsi60" && (a.type === "SIGNAL_PENDING" || a.type === "ENTRY") && a.ts === latest60Ts && a.contracts > 0
        ) || null
      : null
  let obvEntryApproved =
    !riskStateInvalid
      ? sm.actions.find((a) => a.engine === "obv30" && a.type === "ENTRY" && a.ts === latest30Ts && a.contracts > 0) || null
      : null
  let obvArmedApproved =
    !riskStateInvalid
      ? sm.actions.find((a) => a.engine === "obv30" && a.type === "SIGNAL_ARMED" && a.ts === latest30Ts && a.contracts > 0) || null
      : null

  const verdictTitleForLock = (verdictName) => {
    if (verdictName === "HOLDING_POSITION") return "⏸️ 同腿已持有部位（禁止重複做多）"
    if (verdictName === "PENDING_ENTRY") return "⏳ 已有待進場掛單（不重複推播）"
    return "🔒 風控鎖定（0 口）"
  }

  const forceLockEngine = (engObj, verdictName, reasonStr) => {
    if (!engObj) return
    engObj.verdict = verdictName
    engObj.verdictTitle = verdictTitleForLock(verdictName)
    engObj.verdictDetail = reasonStr || verdictTitleForLock(verdictName)
    if (engObj.riskPlan) {
      engObj.riskPlan = {
        ...engObj.riskPlan,
        maxContracts: 0,
        riskLocked: true,
        capBinding: "state_machine_gate",
        lockReason: reasonStr,
        estTotalMarginNtd: 0,
        estTotalMarginPct: 0,
        estTotalNotionalNtd: 0,
        estTotalNotionalPct: 0,
        estTotalRiskNtd: 0,
      }
    }
  }

  const reconcileApprovedWithLiveRisk = (engObj, approvedAction, stateSlot) => {
    if (!engObj || !approvedAction || !engObj.riskPlan) return approvedAction
    const liveMax = isValidFiniteNum(engObj.riskPlan.maxContracts) ? Math.max(0, Math.floor(Number(engObj.riskPlan.maxContracts))) : 0
    const smMax = isValidFiniteNum(approvedAction.contracts) ? Math.max(0, Math.floor(Number(approvedAction.contracts))) : 0
    const finalC = Math.max(0, Math.min(liveMax, smMax))
    if (finalC <= 0) {
      forceLockEngine(
        engObj,
        "RISK_LOCKED",
        engObj.riskPlan.lockReason || "即時報價變動後風控／額度降為 0 口，鎖定不推播"
      )
      if (stateSlot && typeof stateSlot === "object") {
        stateSlot.contracts = 0
      }
      return null
    }
    const rp = engObj.riskPlan
    const estTotalMarginNtd = finalC * Number(rp.marginPerContractNtd || 0)
    const estTotalNotionalNtd = finalC * Number(rp.notionalPerContractNtd || 0)
    const estTotalRiskNtd = finalC * Number(rp.riskPerContractNtd || 0)
    engObj.riskPlan = {
      ...rp,
      maxContracts: finalC,
      riskLocked: false,
      capBinding: finalC < smMax ? "live_quote_risk_downscale" : rp.capBinding,
      estTotalMarginNtd,
      estTotalMarginPct: capitalNtd > 0 ? Number(((estTotalMarginNtd / capitalNtd) * 100).toFixed(2)) : 0,
      estTotalNotionalNtd,
      estTotalNotionalPct: capitalNtd > 0 ? Number(((estTotalNotionalNtd / capitalNtd) * 100).toFixed(1)) : 0,
      estTotalRiskNtd,
    }
    if (typeof engObj.verdictDetail === "string") {
      engObj.verdictDetail = engObj.verdictDetail
        .replace(/可下\s*\d+\s*口/g, `可下 ${finalC} 口`)
        .replace(/口數\s*\d+\s*口/g, `口數 ${finalC} 口`)
    }
    const syncedAction = { ...approvedAction, contracts: finalC }
    if (stateSlot && typeof stateSlot === "object" && isValidFiniteNum(stateSlot.contracts)) {
      stateSlot.contracts = Math.min(Math.floor(Number(stateSlot.contracts)), finalC)
    }
    return syncedAction
  }

  // B2: Cap evaluator display & totals to existing precommitted resting slot even when no new action fires!
  const syncExistingRestingSlot = (engObj, stateSlot) => {
    if (!engObj || !engObj.riskPlan) return
    const liveMax = isValidFiniteNum(engObj.riskPlan.maxContracts)
      ? Math.max(0, Math.floor(Number(engObj.riskPlan.maxContracts)))
      : 0
    const slotC =
      stateSlot && typeof stateSlot === "object" && isValidFiniteNum(stateSlot.contracts)
        ? Math.max(0, Math.floor(Number(stateSlot.contracts)))
        : 0
    const finalC = Math.max(0, Math.min(liveMax, slotC))
    if (finalC <= 0) {
      forceLockEngine(
        engObj,
        "RISK_LOCKED",
        engObj.riskPlan.lockReason || "既有預鎖掛單口數無效或額度降為 0 口，鎖定 0 口"
      )
      if (stateSlot && typeof stateSlot === "object") {
        stateSlot.contracts = 0
      }
      return
    }
    const rp = engObj.riskPlan
    const estTotalMarginNtd = finalC * Number(rp.marginPerContractNtd || 0)
    const estTotalNotionalNtd = finalC * Number(rp.notionalPerContractNtd || 0)
    const estTotalRiskNtd = finalC * Number(rp.riskPerContractNtd || 0)
    engObj.riskPlan = {
      ...rp,
      maxContracts: finalC,
      riskLocked: false,
      capBinding: finalC < liveMax ? "precommitted_resting_cap" : rp.capBinding,
      estTotalMarginNtd,
      estTotalMarginPct: capitalNtd > 0 ? Number(((estTotalMarginNtd / capitalNtd) * 100).toFixed(2)) : 0,
      estTotalNotionalNtd,
      estTotalNotionalPct: capitalNtd > 0 ? Number(((estTotalNotionalNtd / capitalNtd) * 100).toFixed(1)) : 0,
      estTotalRiskNtd,
    }
    if (typeof engObj.verdictDetail === "string") {
      engObj.verdictDetail = engObj.verdictDetail
        .replace(/可下\s*\d+\s*口/g, `可下 ${finalC} 口`)
        .replace(/口數\s*\d+\s*口/g, `口數 ${finalC} 口`)
    }
    if (stateSlot && typeof stateSlot === "object" && finalC < slotC) {
      stateSlot.contracts = finalC
    }
  }

  if (rsi60) {
    if (riskStateInvalid) {
      forceLockEngine(rsi60, "RISK_LOCKED", riskLockReason)
      rsiApprovedAction = null
    } else if (sm.state.rsi60.pos && (!rsiApprovedAction || rsiApprovedAction.type !== "ENTRY")) {
      forceLockEngine(rsi60, "HOLDING_POSITION", `RSI60 同腿已有持倉 (${sm.state.rsi60.pos.contracts} 口)，禁止重複做多`)
      rsiApprovedAction = null
    } else if (
      rsi60.verdict === "FILTERED_OUT" ||
      rsi60.verdict === "LOCKED_ZERO_LOT" ||
      (rsi60.verdict !== "RECENT_SETUP" && rsi60.tradePlan && !rsi60.tradePlan.validRisk)
    ) {
      // B1: Execution condition failed (live gap > maxRisk or price <= SL) ->
      // preserve FILTERED_OUT/LOCKED_ZERO_LOT verdict, lock 0 lots, clear approved alert & pending order!
      rsiApprovedAction = null
      sm.state.rsi60.pending = null
      if (rsi60.riskPlan && (!rsi60.riskPlan.riskLocked || Number(rsi60.riskPlan.maxContracts) > 0)) {
        rsi60.riskPlan = {
          ...rsi60.riskPlan,
          maxContracts: 0,
          riskLocked: true,
          capBinding: rsi60.verdict === "FILTERED_OUT" ? "filtered_out" : "locked",
          lockReason: rsi60.riskPlan.lockReason || rsi60.verdictDetail || "執行條件失效，鎖定 0 口",
          estTotalMarginNtd: 0,
          estTotalMarginPct: 0,
          estTotalNotionalNtd: 0,
          estTotalNotionalPct: 0,
          estTotalRiskNtd: 0,
        }
      }
    } else if (rsi60.verdict === "LONG_SIGNAL" && !rsiApprovedAction) {
      if (sm.state.rsi60.pending && rsi60.riskPlan) {
        const liveMax = isValidFiniteNum(rsi60.riskPlan.maxContracts) ? Math.max(0, Math.floor(Number(rsi60.riskPlan.maxContracts))) : 0
        const pendC = isValidFiniteNum(sm.state.rsi60.pending.contracts) ? Math.floor(Number(sm.state.rsi60.pending.contracts)) : 0
        const capped = Math.min(liveMax, pendC)
        if (capped <= 0) {
          sm.state.rsi60.pending = null
        } else if (capped < pendC) {
          sm.state.rsi60.pending.contracts = capped
        }
      }
      forceLockEngine(
        rsi60,
        sm.state.rsi60.pending ? "PENDING_ENTRY" : "RISK_LOCKED",
        sm.state.rsi60.pending
          ? `已有待進場掛單 (${sm.state.rsi60.pending.contracts} 口)，不重複推播`
          : rsi60.riskPlan?.lockReason || "狀態機未核准新增部位（已存在或額度不足），鎖定 0 口"
      )
    } else if (rsiApprovedAction && rsi60.riskPlan) {
      rsiApprovedAction = reconcileApprovedWithLiveRisk(rsi60, rsiApprovedAction, sm.state.rsi60.pending)
      if (!rsiApprovedAction && sm.state.rsi60.pending && sm.state.rsi60.pending.contracts <= 0) {
        sm.state.rsi60.pending = null
      }
    }
  }

  if (obv30) {
    if (riskStateInvalid) {
      forceLockEngine(obv30, "RISK_LOCKED", riskLockReason)
      obvEntryApproved = null
      obvArmedApproved = null
    } else if (sm.state.obv30.pos && !obvEntryApproved) {
      forceLockEngine(obv30, "HOLDING_POSITION", `OBV30 同腿已有持倉 (${sm.state.obv30.pos.contracts} 口)，禁止重複做多`)
      obvEntryApproved = null
      obvArmedApproved = null
    } else if (obv30.verdict === "SAME_BAR_STOPPED" || obv30.verdict === "LOCKED_ZERO_LOT") {
      obvEntryApproved = null
      obvArmedApproved = null
      if (obv30.verdict === "LOCKED_ZERO_LOT") {
        sm.state.obv30.armed = null
      }
      if (obv30.riskPlan && (!obv30.riskPlan.riskLocked || Number(obv30.riskPlan.maxContracts) > 0)) {
        obv30.riskPlan = {
          ...obv30.riskPlan,
          maxContracts: 0,
          riskLocked: true,
          capBinding: obv30.verdict === "SAME_BAR_STOPPED" ? "same_bar_stopped" : "locked",
          lockReason: obv30.riskPlan.lockReason || obv30.verdictDetail || "風控鎖定 0 口",
          estTotalMarginNtd: 0,
          estTotalMarginPct: 0,
          estTotalNotionalNtd: 0,
          estTotalNotionalPct: 0,
          estTotalRiskNtd: 0,
        }
      }
    } else if (obv30.verdict === "LONG_BOS_SIGNAL" && !obvEntryApproved) {
      forceLockEngine(obv30, "RISK_LOCKED", obv30.riskPlan?.lockReason || "狀態機未核准 OBV 新增進場，鎖定 0 口")
    } else if (obv30.verdict === "ARMED_BOS_WATCH" && !sm.state.obv30.armed) {
      forceLockEngine(obv30, "RISK_LOCKED", obv30.riskPlan?.lockReason || "狀態機未核准 OBV 預掛單（額度不足），鎖定 0 口")
      obvArmedApproved = null
    } else if (obvEntryApproved && obv30.riskPlan) {
      obvEntryApproved = reconcileApprovedWithLiveRisk(obv30, obvEntryApproved, sm.state.obv30.pos)
    } else if (obvArmedApproved && obv30.riskPlan) {
      obvArmedApproved = reconcileApprovedWithLiveRisk(obv30, obvArmedApproved, sm.state.obv30.armed)
      if (!obvArmedApproved && sm.state.obv30.armed && sm.state.obv30.armed.contracts <= 0) {
        sm.state.obv30.armed = null
      }
    } else if (obv30.verdict === "ARMED_BOS_WATCH" && sm.state.obv30.armed && obv30.riskPlan) {
      syncExistingRestingSlot(obv30, sm.state.obv30.armed)
      if (sm.state.obv30.armed && sm.state.obv30.armed.contracts <= 0) {
        sm.state.obv30.armed = null
      }
    }
  }

  // Recompute post-reconciliation totalUsedMarginAllLegs after any live downscale / resting cancellation!
  const finalTotalUsedMarginAllLegs =
    Math.ceil(coreUsedMarginNtd) +
    calcPosMgn(sm.state.rsi60.pos) +
    calcPosMgn(sm.state.rsi60.pending) +
    calcPosMgn(sm.state.obv30.pos) +
    calcPosMgn(sm.state.obv30.armed)

  return {
    ok: true,
    scannedAt: formatTaipeiTs(nowMs).iso,
    profileName: isDualMode
      ? "Bal_TMF60 + 60m RSI + 30m OBV（雙引擎 0.5%R / 35%名目上限）"
      : "Bal_TMF50 + 60m RSI（極簡單引擎 0.75%R / 40%名目上限）",
    capitalNtd,
    market: loaded.market,
    liveQuote: loaded.liveQuote,
    rollover: loaded.rollover,
    riskControls: {
      riskStateValid: !riskStateInvalid,
      riskLockReason,
      coreUsedMarginNtd: Math.ceil(coreUsedMarginNtd),
      totalUsedMarginAllLegs: finalTotalUsedMarginAllLegs,
      usedMarginForRsi,
      usedMarginForObv,
      staticMarginPerContractNtd,
      maxAccountMarginPct,
      hardMaxContractsCap: 5,
    },
    approvedAlerts: {
      rsi60: rsiApprovedAction,
      obv30Entry: obvEntryApproved,
      obv30Armed: obvArmedApproved,
    },
    stateMachineActions: sm.actions,
    barsMeta: {
      closed60m: closed60.length,
      forming60m: forming60?.label || null,
      closed30m: closed30.length,
      forming30m: forming30?.label || null,
    },
    engines: {
      rsi60,
      obv30,
    },
    nextStoredState: {
      ...(loaded.nextStoredState || {}),
      divState: sm.state,
    },
  }
}
