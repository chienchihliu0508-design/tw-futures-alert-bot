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
  minWarmupBars: 75,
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
    return {
      ts,
      label: fmt.label,
      session: r[6] === "d" ? "day" : "night",
      contract: contractMonth,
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
  ])
}

// Merge stored historical bars with fresh live bars, applying Panama backward rollover adjustment
// if the active front-month contract changed (keeps latest bars at exact live price!).
export function mergeBarsWithPanama(storedBars, freshBars, { maxBars = 220, rolloverSpreadOverride = null } = {}) {
  const prev = Array.isArray(storedBars) ? storedBars.map((b) => ({ ...b })) : []
  const next = Array.isArray(freshBars) ? freshBars.map((b) => ({ ...b })) : []
  if (next.length === 0) return { bars: prev.slice(-maxBars), rolled: false, rollSpread: 0 }
  if (prev.length === 0) return { bars: next.sort((a, b) => a.ts - b.ts).slice(-maxBars), rolled: false, rollSpread: 0 }

  prev.sort((a, b) => a.ts - b.ts)
  next.sort((a, b) => a.ts - b.ts)

  const lastPrev = prev[prev.length - 1]
  const firstNext = next[0]
  let rolled = false
  let rollSpread = 0

  if (
    lastPrev.contract &&
    firstNext.contract &&
    lastPrev.contract !== firstNext.contract
  ) {
    // Only apply Panama adjustment if we have an explicit spread OR fresh bars do NOT overlap on same contract
    if (Number.isFinite(rolloverSpreadOverride)) {
      rollSpread = rolloverSpreadOverride
    } else {
      // Estimate rollover gap only if firstNext immediately follows lastPrev (or overlaps at boundary)
      const overlapPrev = prev.find((b) => b.ts === firstNext.ts)
      const refClose = overlapPrev ? overlapPrev.close : lastPrev.close
      const refOpen = overlapPrev ? firstNext.close : firstNext.open
      const cand = refOpen - refClose
      if (Number.isFinite(cand) && refClose > 0 && Math.abs(cand) / refClose < 0.05) {
        rollSpread = cand
      }
    }
    if (rollSpread !== 0) {
      for (const b of prev) {
        b.open = round2(b.open + rollSpread)
        b.high = round2(b.high + rollSpread)
        b.low = round2(b.low + rollSpread)
        b.close = round2(b.close + rollSpread)
      }
      rolled = true
    }
  }

  const byTs = new Map()
  for (const b of prev) byTs.set(b.ts, b)
  for (const b of next) {
    const existing = byTs.get(b.ts)
    if (!existing) {
      byTs.set(b.ts, b)
    } else {
      // Fresh TAIFEX bar overwrites stored bar (ensuring latest partial->closed update)
      byTs.set(b.ts, {
        ...existing,
        ...b,
        contract: b.contract || existing.contract,
      })
    }
  }
  const merged = Array.from(byTs.values()).sort((a, b) => a.ts - b.ts).slice(-maxBars)
  return { bars: merged, rolled, rollSpread: round2(rollSpread) ?? 0 }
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

// Exact port of divergence_fib_engine.py:find_causal_pivots(arr, left=5, right=3, mode="low")
export function findCausalLowPivots(lows, left = 5, right = 3) {
  const n = lows.length
  if (n < left + right + 1) return []
  const raw = []
  for (let p = left; p <= n - 1 - right; p++) {
    const val = lows[p]
    let minVal = Infinity
    for (let k = p - left; k <= p + right; k++) {
      if (lows[k] < minVal) minVal = lows[k]
    }
    if (val === minVal) raw.push(p)
  }
  // Deduplicate consecutive equal-value pivots within `right` bars (keep rightmost)
  if (raw.length <= 1) return raw
  const keep = []
  for (let k = 0; k < raw.length; k++) {
    if (k + 1 < raw.length && raw[k + 1] - raw[k] <= right && lows[raw[k + 1]] === lows[raw[k]]) {
      continue
    }
    keep.push(raw[k])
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
export function evaluateRsi60mImmediate2R(closedBars, {
  livePrice = null,
  pointValue = 10,
  rtPts = 9.2,
  capitalNtd = DEFAULT_CAPITAL_NTD,
  riskPct = DIV_DEFAULTS.singleRsiRiskPct,
  maxNotionalPct = DIV_DEFAULTS.singleRsiNotionalCap,
} = {}) {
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

  const events = detectBullishDivergenceEvents(closedBars, rsi, {
    indZoneLow: DIV_DEFAULTS.rsiOversoldZone,
  })
  const latestEv = events.length > 0 ? events[events.length - 1] : null
  const barsSinceLastEv = latestEv ? latestIdx - latestEv.confirmIdx : Infinity

  const refEntry = Number.isFinite(Number(livePrice)) && Number(livePrice) > 0
    ? Number(livePrice)
    : latestBar.close

  let verdict = "PASS"
  let verdictTitle = "空手觀望 (PASS)"
  let verdictDetail = `最新 60m 收盤 RSI(14) = ${round2(latestRsi) ?? "—"}，未確認新底背離訊號。`
  let signalEvent = null
  let tradePlan = null
  let riskPlan = null
  let rejectReason = null

  const buildPlan = (ev, entryPx, atrRef) => {
    const slPx = ev.p0Price
    const stopDist = entryPx - slPx
    const minRisk = Math.max(DIV_DEFAULTS.minRiskAtrMult * atrRef, DIV_DEFAULTS.rsiMinRiskPct * entryPx)
    const maxRisk = DIV_DEFAULTS.maxRiskAtrMult * atrRef
    const validRisk = Number.isFinite(atrRef) && atrRef > 0 && stopDist >= minRisk && stopDist <= maxRisk
    const tp = {
      direction: "long",
      entryPrice: round2(entryPx),
      stopPrice: round2(slPx),
      stopDist: round2(stopDist),
      stopPct: entryPx > 0 ? round2((stopDist / entryPx) * 100) : null,
      target2RPrice: round2(entryPx + 2.0 * stopDist),
      minRiskPts: round2(minRisk),
      maxRiskPts: round2(maxRisk),
      maxHoldBars: 120,
      validRisk,
    }
    const rp = stopDist > 0
      ? computeDivergenceRiskPlan({
          entryPrice: entryPx,
          stopDist,
          pointValue,
          capitalNtd,
          riskPct,
          maxNotionalPct,
          rtPts,
        })
      : null
    return { tp, rp }
  }

  if (latestEv && barsSinceLastEv === 0) {
    // Confirmed on the MOST RECENT closed 60m bar!
    const { tp, rp } = buildPlan(latestEv, refEntry, latestAtr)
    signalEvent = latestEv
    tradePlan = tp
    riskPlan = rp
    if (tp.validRisk) {
      verdict = "LONG_SIGNAL"
      verdictTitle = "🟢 觸發 60m RSI 底背離做多 (Immediate 2R)"
      verdictDetail = `60m 收盤確認 RSI 底背離（${latestEv.p1Bar.label} 低點 ${latestEv.p1Low}/RSI ${round2(latestEv.p1Ind)} → ${latestEv.p2Bar.label} 新低 ${latestEv.p2Low}/RSI ${round2(latestEv.p2Ind)}）。參考進場 ${tp.entryPrice}，掛 OCO 停損 ${tp.stopPrice}（${tp.stopDist} 點）與 +2R 停利 ${tp.target2RPrice}。`
    } else {
      rejectReason = tp.stopDist <= 0
        ? `現價 ${tp.entryPrice} 已跌破樞紐停損 ${tp.stopPrice}`
        : `停損距離 ${tp.stopDist} 點超出合理區間 [${tp.minRiskPts} ~ ${tp.maxRiskPts} 點]`
      verdict = "FILTERED_OUT"
      verdictTitle = "⚪ 背離已確認但未過風控門檻 (FILTERED)"
      verdictDetail = `60m RSI 出現底背離，但${rejectReason}，依回測紀律略過不進場。`
    }
  } else if (latestEv && barsSinceLastEv >= 1 && barsSinceLastEv <= 2 && refEntry > latestEv.p0Price) {
    // Recently confirmed (1-2 hours ago) — display for situational awareness in /div summary (not pushed as fresh breakout)
    const { tp, rp } = buildPlan(latestEv, refEntry, latestAtr)
    signalEvent = latestEv
    tradePlan = tp
    riskPlan = rp
    verdict = "RECENT_SETUP"
    verdictTitle = `🟡 近期已確認 60m RSI 底背離（${barsSinceLastEv} 根 60m 前）`
    verdictDetail = `確認於 ${latestEv.confirmBar.label}，樞紐停損 ${latestEv.p0Price} 尚未跌破；若尚未進場勿盲目追高。`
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
      minRiskPts: Number.isFinite(latestAtr) ? round2(Math.max(DIV_DEFAULTS.minRiskAtrMult * latestAtr, DIV_DEFAULTS.rsiMinRiskPct * refEntry)) : null,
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
export function evaluateObv30mNecklineBos(closedBars, {
  livePrice = null,
  pointValue = 10,
  rtPts = 9.2,
  capitalNtd = DEFAULT_CAPITAL_NTD,
  riskPct = DIV_DEFAULTS.dualObvRiskPct,
  maxNotionalPct = DIV_DEFAULTS.dualObvNotionalCap,
} = {}) {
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

  const events = detectBullishDivergenceEvents(closedBars, obv, { indZoneLow: null })

  // Walk through events strictly causally to determine whether an active BOS order is ARMED or JUST TRIGGERED on latest closed bar!
  let activePending = null // { ev, trigPx, slPx, expIdx }
  let triggeredOnLatest = null

  const evByConfirm = new Map()
  for (const e of events) evByConfirm.set(e.confirmIdx, e)

  const scanStart = Math.max(0, n - 80)
  for (let i = scanStart; i < n; i++) {
    const b = closedBars[i]
    const aPrev = i > 0 ? atr[i - 1] : NaN
    // Check pending BOS order on bar i (armed strictly before bar i open)
    if (activePending) {
      if (i >= activePending.expIdx || b.low <= activePending.slPx) {
        activePending = null
      } else if (b.high >= activePending.trigPx) {
        const fillPx = Math.max(b.open, activePending.trigPx)
        const stopDist = fillPx - activePending.slPx
        const minRisk = Math.max(DIV_DEFAULTS.minRiskAtrMult * aPrev, DIV_DEFAULTS.obvMinRiskPct * fillPx)
        const maxRisk = DIV_DEFAULTS.maxRiskAtrMult * aPrev
        const validRisk = Number.isFinite(aPrev) && aPrev > 0 && stopDist >= minRisk && stopDist <= maxRisk
        const sameBarSl = b.low <= activePending.slPx
        if (i === latestIdx && validRisk && !sameBarSl) {
          triggeredOnLatest = {
            ev: activePending.ev,
            fillPx,
            slPx: activePending.slPx,
            stopDist,
            atrRef: aPrev,
            minRisk,
            maxRisk,
          }
        }
        activePending = null
      }
    }
    // Arm new BOS order confirmed at bar i close (only if close < neckline and neckline > p0)
    const ev = evByConfirm.get(i)
    if (!activePending && ev) {
      if (b.close < ev.neckline && ev.neckline > ev.p0Price) {
        activePending = {
          ev,
          trigPx: ev.neckline,
          slPx: ev.p0Price,
          expIdx: i + DIV_DEFAULTS.obvBosExpiryBars,
        }
      }
    }
  }

  let verdict = "PASS"
  let verdictTitle = "空手觀望 (PASS)"
  let verdictDetail = `目前無待突破之 30m OBV 底背離頸線（近 80 根共偵測 ${events.filter((e) => e.confirmIdx >= scanStart).length} 次背離）。`
  let signalEvent = null
  let tradePlan = null
  let riskPlan = null

  if (triggeredOnLatest) {
    const { ev, fillPx, slPx, stopDist, atrRef, minRisk, maxRisk } = triggeredOnLatest
    signalEvent = ev
    tradePlan = {
      direction: "long",
      entryPrice: round2(fillPx),
      necklinePrice: round2(ev.neckline),
      stopPrice: round2(slPx),
      stopDist: round2(stopDist),
      stopPct: fillPx > 0 ? round2((stopDist / fillPx) * 100) : null,
      trailActivate1R: round2(fillPx + stopDist),
      trailAtrDist: round2(DIV_DEFAULTS.obvTrailAtrMult * atrRef),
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
    })
    verdict = "LONG_BOS_SIGNAL"
    verdictTitle = "🟢 觸發 30m OBV 底背離頸線突破做多 (BOS Trail)"
    verdictDetail = `30m 收盤突破 OBV 底背離頸線 ${ev.neckline}（停損 ${slPx}，距 ${tradePlan.stopDist} 點）。達 +1R (${tradePlan.trailActivate1R}) 後啟動 2.5×ATR (${tradePlan.trailAtrDist} 點) 移動停利。`
  } else if (activePending) {
    const { ev, trigPx, slPx, expIdx } = activePending
    const remBars = Math.max(0, expIdx - latestIdx)
    const stopDist = trigPx - slPx
    const minRisk = Number.isFinite(latestAtr) ? Math.max(DIV_DEFAULTS.minRiskAtrMult * latestAtr, DIV_DEFAULTS.obvMinRiskPct * trigPx) : NaN
    const maxRisk = Number.isFinite(latestAtr) ? DIV_DEFAULTS.maxRiskAtrMult * latestAtr : NaN
    const validRisk = Number.isFinite(latestAtr) && latestAtr > 0 && stopDist >= minRisk && stopDist <= maxRisk
    if (validRisk) {
      signalEvent = ev
      tradePlan = {
        direction: "long",
        entryPrice: round2(trigPx),
        necklinePrice: round2(trigPx),
        stopPrice: round2(slPx),
        stopDist: round2(stopDist),
        stopPct: trigPx > 0 ? round2((stopDist / trigPx) * 100) : null,
        trailActivate1R: round2(trigPx + stopDist),
        trailAtrDist: round2(DIV_DEFAULTS.obvTrailAtrMult * latestAtr),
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
      })
      const curPx = Number.isFinite(Number(livePrice)) && Number(livePrice) > 0 ? Number(livePrice) : latestBar.close
      const distToTrig = round2(trigPx - curPx)
      verdict = "ARMED_BOS_WATCH"
      verdictTitle = `🟡 30m OBV 頸線蓄勢待突破（觸發價 ${trigPx}）`
      verdictDetail = `已確認 30m OBV 底背離（${ev.p1Bar.label} → ${ev.p2Bar.label}），可預掛 Stop-Buy 突破買單於頸線 ${trigPx}（距現價 ${distToTrig >= 0 ? `+${distToTrig}` : distToTrig} 點），停損 ${slPx}，剩餘有效 ${remBars} 根 30m K。`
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

  // Hydrate stored bars (or fall back to bundled pure-TMF cold-start seed bars on first run!)
  const storedContract = storedState?.contract || SEED_CONTRACT
  const usingSeed60 = !storedState?.bars60m?.length
  const usingSeed30 = !storedState?.bars30m?.length
  const base60 = usingSeed60
    ? unpackSeedBars(SEED_BARS_60M, SEED_CONTRACT)
    : unpackSeedBars(storedState.bars60m, storedContract)
  const base30 = usingSeed30
    ? unpackSeedBars(SEED_BARS_30M, SEED_CONTRACT)
    : unpackSeedBars(storedState.bars30m, storedContract)

  // If cold-starting on MXF/TXF (different contract multiplier -> different volume scale than TMF),
  // scale seed volume linearly so OBV stays seamless across the seed->live boundary.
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

  const envCap = Number(globalThis.process?.env?.ACCOUNT_CAPITAL_NTD)
  const capitalNtd = Number.isFinite(Number(opts.capitalNtd)) && Number(opts.capitalNtd) > 0
    ? Number(opts.capitalNtd)
    : Number.isFinite(envCap) && envCap > 0
      ? envCap
      : DEFAULT_CAPITAL_NTD

  const rsiRiskPct = Number.isFinite(Number(opts.rsiRiskPct)) && Number(opts.rsiRiskPct) > 0
    ? Number(opts.rsiRiskPct)
    : isDualMode
      ? DIV_DEFAULTS.dualRsiRiskPct
      : DIV_DEFAULTS.singleRsiRiskPct
  const rsiNotionalCap = Number.isFinite(Number(opts.rsiNotionalCap)) && Number(opts.rsiNotionalCap) > 0
    ? Number(opts.rsiNotionalCap)
    : isDualMode
      ? DIV_DEFAULTS.dualRsiNotionalCap
      : DIV_DEFAULTS.singleRsiNotionalCap
  const obvRiskPct = Number.isFinite(Number(opts.obvRiskPct)) && Number(opts.obvRiskPct) > 0
    ? Number(opts.obvRiskPct)
    : DIV_DEFAULTS.dualObvRiskPct
  const obvNotionalCap = Number.isFinite(Number(opts.obvNotionalCap)) && Number(opts.obvNotionalCap) > 0
    ? Number(opts.obvNotionalCap)
    : DIV_DEFAULTS.dualObvNotionalCap

  const loaded = await loadDivergenceMarketBars(market, {
    storedState: opts.storedState || null,
    nowMs,
  })

  const { closed: closed60, forming: forming60 } = splitClosedBars(loaded.bars60m, 60, nowMs)
  const { closed: closed30, forming: forming30 } = splitClosedBars(loaded.bars30m, 30, nowMs)

  const rsi60 = enginesCfg.rsi60
    ? evaluateRsi60mImmediate2R(closed60, {
        livePrice: loaded.liveQuote.lastPrice,
        pointValue: loaded.market.pointValue,
        rtPts: loaded.market.rtPts,
        capitalNtd,
        riskPct: rsiRiskPct,
        maxNotionalPct: rsiNotionalCap,
      })
    : null

  const obv30 = enginesCfg.obv30
    ? evaluateObv30mNecklineBos(closed30, {
        livePrice: loaded.liveQuote.lastPrice,
        pointValue: loaded.market.pointValue,
        rtPts: loaded.market.rtPts,
        capitalNtd,
        riskPct: obvRiskPct,
        maxNotionalPct: obvNotionalCap,
      })
    : null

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
    nextStoredState: loaded.nextStoredState,
  }
}
