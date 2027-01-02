/**
 * 海外低摩擦微指雙引擎 4H 跨日波段掃描器（v3.0）
 *
 * 依據 2017–2026（10 年 747 萬筆分 K ＋ CME 真實期貨交叉驗證 ＋ 2,429 次 Prop Firm 滾動模擬）
 * 唯二全數通過 5 關鐵門之海外引擎：
 *
 * 1. 首選防守主力 — Dual 4H 2A-突破 (3.0ATR)（MNQ/US100 + MGC/XAUUSD，僅做多）：
 *    - 10 年 PF = 1.68（2x 滑價壓測 1.63）、Sharpe = 1.33（壓測 1.25）、1%R MDD 12.0%、Calmar 1.08、CI95 = +0.131
 *    - 規則：嚴格因果前一日日盤收盤 > 日線 MA60（只做多）→ 4H 收盤突破前 20K 高點，於次 4H 開盤進場；
 *            初始硬停損 = 開盤 - 2.0×ATR14；出場 = 3.0×ATR14 吊燈追蹤停利 或 收破前 20K 低點。
 *
 * 2. 高週轉引擎 — Dual 4H 2B-純MA60（MNQ/US100 + MGC/XAUUSD，僅做多）：
 *    - 10 年年均 96.2 筆、PF = 1.66（壓測 1.59）、Sharpe = 1.33、1%R CAGR +21.6%、0.35% 考關過關率 88.2%
 *    - 規則：4H 收盤站上 4H MA60 次 4H 開盤做多；初始硬停損 = min(2.0×ATR14, 3%上限)；收破 4H MA60 次 4H 開盤平倉。
 */

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

const YAHOO_HOSTS = ["https://query2.finance.yahoo.com", "https://query1.finance.yahoo.com"]

export const GLOBAL_4H_PRODUCTS = {
  mnq: {
    id: "mnq",
    symbol: "MNQ=F",
    fallbackSymbol: "NQ=F",
    propSymbol: "US100 / NAS100",
    label: "微型那斯達克 MNQ (US100)",
    microPointValueUsd: 2.0, // CME MNQ: US$2 per 1.0 pt
    defaultCfdUsdPerPtPerLot: 1.0, // Typical Swing CFD (e.g. FTMO US100.cash = US$1/pt per 1.00 lot; verify broker spec)
    priceDecimals: 2,
    roundTripCostPts: 1.85,
  },
  mgc: {
    id: "mgc",
    symbol: "MGC=F",
    fallbackSymbol: "GC=F",
    propSymbol: "XAUUSD",
    label: "微型黃金 MGC (XAUUSD)",
    microPointValueUsd: 10.0, // CME MGC: US$10 per $1.00/oz
    defaultCfdUsdPerPtPerLot: 100.0, // Standard XAUUSD 1.00 lot = 100 oz = US$100 per $1.00 move (0.01 lot = US$1)
    priceDecimals: 2,
    roundTripCostPts: 0.57,
  },
}

function pad2(n) {
  return n < 10 ? `0${n}` : `${n}`
}

function roundN(v, decimals = 2) {
  if (!Number.isFinite(v)) return null
  const f = 10 ** decimals
  return Math.round(v * f) / f
}

function parseNum(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : NaN
}

function formatUtcIso(tsMs) {
  const d = new Date(tsMs)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`
}

function formatTaipeiShort(tsMs) {
  const d = new Date(tsMs + 8 * 3600 * 1000)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} TPE`
}

/**
 * 計算時間戳（UTC ms）所屬的 Globex 交易日（固定 EST UTC-5、以 18:00 EST = 23:00 UTC 作為新交易日起點）
 * 例：2026-12-23 23:00 UTC (= 18:00 EST) 歸屬為 Globex 交易日 2026-12-24。
 */
export function getGlobexTradeDate(tsMs) {
  // Shift by +1 hour from UTC so 23:00 UTC rolls over to 00:00 of the next UTC calendar date!
  // Proof: 18:00 EST (UTC-5) = 23:00 UTC; adding +1h => 00:00 next day.
  const shifted = new Date(tsMs + 3600 * 1000)
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`
}

/**
 * 計算時間戳（UTC ms）對應的 Globex 18:00 EST 錨定 4H K 棒起始時間（UTC ms）。
 * 錨點為每日 23:00, 03:00, 07:00, 11:00, 15:00, 19:00 UTC（對應台北時間 07:00, 11:00, 15:00, 19:00, 23:00, 03:00）。
 */
export function getGlobex4HBucketStartMs(tsMs) {
  const fourHoursMs = 4 * 3600 * 1000
  const offsetMs = 3600 * 1000 // +1h aligns 23:00 UTC to 00:00 boundary
  const aligned = Math.floor((tsMs + offsetMs) / fourHoursMs) * fourHoursMs - offsetMs
  return aligned
}

/**
 * 將 1H K 棒重採樣為 Globex 18:00 EST 錨定之 4H K 棒，並嚴格區分「已收盤 4H」與「形成中 4H」（防重繪偷看）
 */
export function resample1HToGlobex4H(bars1H, nowMs = Date.now()) {
  const sorted = (bars1H || [])
    .filter(
      (b) =>
        Number.isFinite(b.tsMs) &&
        Number.isFinite(b.open) &&
        Number.isFinite(b.high) &&
        Number.isFinite(b.low) &&
        Number.isFinite(b.close) &&
        b.open > 0 &&
        b.close > 0
    )
    .slice()
    .sort((a, b) => a.tsMs - b.tsMs)

  const buckets = new Map()
  for (const b of sorted) {
    const startMs = getGlobex4HBucketStartMs(b.tsMs)
    const endMs = startMs + 4 * 3600 * 1000
    const existing = buckets.get(startMs)
    if (!existing) {
      buckets.set(startMs, {
        tsMs: startMs,
        endMs,
        globexDate: getGlobexTradeDate(startMs),
        labelUtc: formatUtcIso(startMs),
        labelTpe: formatTaipeiShort(startMs),
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: Math.max(0, b.volume || 0),
        subBars: 1,
      })
    } else {
      existing.high = Math.max(existing.high, b.high)
      existing.low = Math.min(existing.low, b.low)
      existing.close = b.close
      existing.volume += Math.max(0, b.volume || 0)
      existing.subBars += 1
    }
  }

  const all4H = Array.from(buckets.values()).sort((a, b) => a.tsMs - b.tsMs)
  if (all4H.length === 0) {
    return { closedBars: [], formingBar: null }
  }

  // A 4H bar is strictly closed only when current time >= bar endMs (or a newer 4H bar already exists after it)
  const closedBars = []
  let formingBar = null
  for (let idx = 0; idx < all4H.length; idx++) {
    const bar = all4H[idx]
    const isLast = idx === all4H.length - 1
    if (isLast && nowMs < bar.endMs) {
      formingBar = bar
    } else {
      closedBars.push(bar)
    }
  }

  return { closedBars, formingBar }
}

/**
 * 計算已收盤 4H 指標：MA60、Wilder ATR14、前 20K 高低點（嚴格不含當根 K 棒）
 */
export function compute4HIndicators(closedBars) {
  const n = closedBars.length
  const ma60 = new Array(n).fill(NaN)
  const tr = new Array(n).fill(NaN)
  const atr14 = new Array(n).fill(NaN)
  const prev20High = new Array(n).fill(NaN)
  const prev20Low = new Array(n).fill(NaN)

  let sum60 = 0
  for (let i = 0; i < n; i++) {
    const b = closedBars[i]
    sum60 += b.close
    if (i >= 60) sum60 -= closedBars[i - 60].close
    if (i >= 59) ma60[i] = sum60 / 60

    const prevC = i > 0 ? closedBars[i - 1].close : b.close
    tr[i] = Math.max(b.high - b.low, Math.abs(b.high - prevC), Math.abs(b.low - prevC))

    if (i === 13) {
      let s = 0
      for (let k = 0; k <= 13; k++) s += tr[k]
      atr14[i] = s / 14
    } else if (i > 13) {
      atr14[i] = (atr14[i - 1] * 13 + tr[i]) / 14
    }

    if (i >= 20) {
      let hi = -Infinity
      let lo = Infinity
      for (let k = i - 20; k < i; k++) {
        if (closedBars[k].high > hi) hi = closedBars[k].high
        if (closedBars[k].low < lo) lo = closedBars[k].low
      }
      prev20High[i] = hi
      prev20Low[i] = lo
    }
  }

  return { ma60, tr, atr14, prev20High, prev20Low }
}

/**
 * 嚴格因果計算前一日完成日 K 之 MA60 濾網（只讀取 date < currentGlobexDate 之已完成日 K）
 */
export function evaluateCausalDailyMA60(dailyBars, currentGlobexDate) {
  const completed = (dailyBars || [])
    .filter(
      (b) =>
        b.date &&
        b.date < currentGlobexDate &&
        Number.isFinite(b.close) &&
        b.close > 0
    )
    .slice()
    .sort((a, b) => a.date.localeCompare(b.date))

  if (completed.length < 60) {
    throw new Error(`日線資料不足 60 根（目前 ${completed.length} 根，截斷日 < ${currentGlobexDate}）`)
  }

  const last60 = completed.slice(-60)
  const ma60 = last60.reduce((acc, b) => acc + b.close, 0) / 60
  const latestDay = completed[completed.length - 1]
  const distPts = latestDay.close - ma60
  const distPct = (distPts / ma60) * 100

  return {
    date: latestDay.date,
    close: roundN(latestDay.close, 2),
    ma60: roundN(ma60, 2),
    distPts: roundN(distPts, 2),
    distPct: roundN(distPct, 2),
    isBullish: latestDay.close > ma60,
    dailyBarsUsed: completed.length,
  }
}

/**
 * 同步計算 Swing Prop CFD 彈性手數（精準 2 位小數）與 CME 微型期貨口數
 */
export function calculateGlobal4HSizing({
  entryPrice,
  stopDist,
  product,
  propAccountUsd = 100000,
  riskPct = 0.5,
  cfdUsdPerPtPerLot = null,
}) {
  if (!Number.isFinite(entryPrice) || entryPrice <= 0 || !Number.isFinite(stopDist) || stopDist <= 0) {
    return null
  }
  const usdPerLotPt =
    Number.isFinite(cfdUsdPerPtPerLot) && cfdUsdPerPtPerLot > 0
      ? cfdUsdPerPtPerLot
      : product.defaultCfdUsdPerPtPerLot

  const riskBudgetUsd = roundN(propAccountUsd * (riskPct / 100), 2)
  const cfdRiskPer1LotUsd = stopDist * usdPerLotPt
  const cfdLots = Math.floor((riskBudgetUsd / cfdRiskPer1LotUsd) * 100) / 100
  const cfdActualRiskUsd = roundN(cfdLots * cfdRiskPer1LotUsd, 2)
  const cfdActualRiskPct = roundN((cfdActualRiskUsd / propAccountUsd) * 100, 2)

  const microRiskPerLotUsd = roundN(stopDist * product.microPointValueUsd, 2)
  const microLots = Math.floor(riskBudgetUsd / microRiskPerLotUsd)
  const minAccountFor1MicroUsd = Math.ceil(microRiskPerLotUsd / (riskPct / 100))

  return {
    propAccountUsd,
    riskPct,
    riskBudgetUsd,
    cfdUsdPerPtPerLot: usdPerLotPt,
    cfdLots: roundN(cfdLots, 2),
    cfdActualRiskUsd,
    cfdActualRiskPct,
    microPointValueUsd: product.microPointValueUsd,
    microRiskPerLotUsd,
    microLots,
    minAccountFor1MicroUsd,
  }
}

/**
 * 評估單一海外商品（MNQ / MGC）在最新已收盤 4H 上的 2A-突破 (3.0ATR) 與 2B-純MA60 完整狀態
 */
export function evaluateGlobal4HInstrument({
  product,
  closedBars4H,
  formingBar4H = null,
  dailyBars,
  propAccountUsd = 100000,
  riskPct2A = 0.5,
  riskPct2B = 0.35,
  cfdUsdPerPtPerLot = null,
  activeStop2A = null,
  activeStop2B = null,
}) {
  if (!Array.isArray(closedBars4H) || closedBars4H.length < 62) {
    throw new Error(`${product.id.toUpperCase()} 已收盤 4H K 棒不足（目前 ${closedBars4H?.length ?? 0} 根，需 ≥ 62 根）`)
  }

  const ind = compute4HIndicators(closedBars4H)
  const i = closedBars4H.length - 1
  const latest = closedBars4H[i]
  const prev = closedBars4H[i - 1]

  const atr14 = ind.atr14[i]
  const ma60 = ind.ma60[i]
  const prevMa60 = ind.ma60[i - 1]
  const prev20High = ind.prev20High[i]
  const prev20Low = ind.prev20Low[i]
  const prevBar20High = ind.prev20High[i - 1]

  // Strictly causal Daily MA60 filter (only days strictly before latest closed 4H bar's Globex trade date)
  const dailyFilter = evaluateCausalDailyMA60(dailyBars, latest.globexDate)

  // Live price reference (prefer forming bar open/close if present, else latest closed 4H close)
  const entryRef = formingBar4H?.open || latest.close
  const livePrice = formingBar4H?.close || latest.close
  const liveLow = formingBar4H ? Math.min(latest.low, formingBar4H.low) : latest.low

  // --- Model 2A: Daily MA60 Long-Only + 4H 20K Breakout + 2.0xATR Stop + 3.0xATR Chandelier / 20K Low Exit ---
  const broke20HighNow = latest.close > prev20High
  const broke20HighPrev = prev.close > prevBar20High
  const broke20LowNow = latest.close < prev20Low

  const stopDist2A = roundN(2.0 * atr14, product.priceDecimals)
  const stopPrice2A = roundN(entryRef - stopDist2A, product.priceDecimals)
  const stopPct2A = roundN((stopDist2A / entryRef) * 100, 2)
  const chandelier3AtrRef = roundN(latest.high - 3.0 * atr14, product.priceDecimals)

  let signal2A = "STAY_FLAT"
  let actionTitle2A = "⚪ 空手觀望"
  let actionDetail2A = ""
  let isUrgent2A = false

  if (!dailyFilter.isBullish) {
    signal2A = broke20LowNow ? "EXIT_LONG" : "FILTERED_BEAR_DAILY"
    actionTitle2A = broke20LowNow
      ? "🔴 【2A 出場】跌破前 20K 低點（且日線在 MA60 下）"
      : "⚪ 日線 < MA60（僅多濾網關閉，空手觀望）"
    actionDetail2A = `前日日盤收盤 ${dailyFilter.close} ≤ 日線 MA60 (${dailyFilter.ma60})，不開新多單；若原有倉位仍持有，請嚴守 3×ATR 吊燈或前 20K 低點 (${roundN(prev20Low, product.priceDecimals)}) 出場。`
    isUrgent2A = broke20LowNow
  } else if (broke20HighNow && !broke20HighPrev) {
    signal2A = "NEW_LONG_ENTRY"
    actionTitle2A = "🟢 【2A 新多頭起爆】4H 收盤突破前 20K 高點 → 立即開盤做多"
    actionDetail2A = `日線多頭濾網通過（${dailyFilter.close} > MA60 ${dailyFilter.ma60}）且 4H 收盤 ${roundN(latest.close, 2)} 突破前 20K 高點 ${roundN(prev20High, 2)}！次 4H 開盤進場，掛初始硬停損 ${stopPrice2A}（-2×ATR14）。`
    isUrgent2A = true
  } else if (broke20HighNow && broke20HighPrev) {
    signal2A = "CONTINUATION_LONG"
    actionTitle2A = "🟢 【2A 強勢續破】持倉續抱並上移 3×ATR 吊燈停利"
    actionDetail2A = `多頭延續突破前 20K 高點 (${roundN(prev20High, 2)})，已持倉者續抱並檢查是否可將吊燈移至 ${chandelier3AtrRef}。`
  } else if (broke20LowNow) {
    signal2A = "EXIT_LONG"
    actionTitle2A = "🔴 【2A 出場訊號】4H 收破前 20K 低點 → 持倉平倉"
    actionDetail2A = `4H 收盤 ${roundN(latest.close, 2)} 跌破前 20K 反向低點 ${roundN(prev20Low, 2)}！持有多單者於次 4H 開盤平倉離場。`
    isUrgent2A = true
  } else {
    const distToBreakoutPts = roundN(prev20High - latest.close, product.priceDecimals)
    const distToBreakoutPct = roundN((distToBreakoutPts / latest.close) * 100, 2)
    signal2A = "WATCH_LONG_BULL_DAILY"
    actionTitle2A = `🟡 【2A 多頭蓄勢】日線偏多，距 20K 突破差 +${distToBreakoutPts} 點 (+${distToBreakoutPct}%)`
    actionDetail2A = `日線站上 MA60 允許做多，但尚未突破前 20K 高點 (${roundN(prev20High, 2)})；空手者耐心等待收盤突破，持倉者守吊燈 ${chandelier3AtrRef} / 前 20K 低 ${roundN(prev20Low, 2)}。`
  }

  const sizing2A = calculateGlobal4HSizing({
    entryPrice: entryRef,
    stopDist: stopDist2A,
    product,
    propAccountUsd,
    riskPct: riskPct2A,
    cfdUsdPerPtPerLot,
  })

  // Active stop check for 2A
  let activeStopAlert2A = null
  const parsedStop2A = parseNum(activeStop2A)
  if (Number.isFinite(parsedStop2A) && parsedStop2A > 0) {
    const suggestedTrail = Math.max(parsedStop2A, chandelier3AtrRef)
    if (liveLow <= parsedStop2A) {
      activeStopAlert2A = {
        triggered: true,
        activeStop: parsedStop2A,
        suggestedTrail: roundN(suggestedTrail, product.priceDecimals),
        message: `🚨 【2A 觸及停損/追蹤線】最新低點 ${roundN(liveLow, 2)} ≤ 設定停損 ${parsedStop2A}，確認已平倉離場！`,
      }
      isUrgent2A = true
    } else {
      const canRaise = suggestedTrail > parsedStop2A
      activeStopAlert2A = {
        triggered: false,
        activeStop: parsedStop2A,
        suggestedTrail: roundN(suggestedTrail, product.priceDecimals),
        canRaise,
        message: canRaise
          ? `📈 【2A 吊燈上移提醒】3×ATR 吊燈已升至 ${roundN(suggestedTrail, 2)}（高於目前停損 ${parsedStop2A}），請順勢上移停損鎖利！`
          : `🛡️ 2A 持倉停損 ${parsedStop2A} 安全（3×ATR 吊燈 ${chandelier3AtrRef}，尚未上移）`,
      }
    }
  }

  // --- Model 2B: Pure 4H MA60 Long-Only + min(2.0xATR14, 3%) Hard Stop ---
  const above4hMa60 = latest.close > ma60
  const prevAbove4hMa60 = prev.close > prevMa60
  const atr2xDist2B = 2.0 * atr14
  const pct3Dist2B = entryRef * 0.03
  const stopDist2B = roundN(Math.min(atr2xDist2B, pct3Dist2B), product.priceDecimals)
  const stopPrice2B = roundN(entryRef - stopDist2B, product.priceDecimals)
  const stopPct2B = roundN((stopDist2B / entryRef) * 100, 2)
  const capRule2B = atr2xDist2B <= pct3Dist2B ? "2.0×ATR14" : "3% 硬上限"

  let signal2B = "STAY_FLAT"
  let actionTitle2B = "⚪ 空手觀望（4H 收盤 ≤ MA60）"
  let isUrgent2B = false

  if (!prevAbove4hMa60 && above4hMa60) {
    signal2B = "NEW_LONG_ENTRY"
    actionTitle2B = "🟢 【2B 新進場】4H 收盤剛站上 4H MA60 → 次 4H 開盤做多"
    isUrgent2B = true
  } else if (prevAbove4hMa60 && above4hMa60) {
    signal2B = "HOLD_LONG"
    actionTitle2B = "🟢 【2B 續抱】4H 收盤續站 MA60 之上"
  } else if (prevAbove4hMa60 && !above4hMa60) {
    signal2B = "NEW_EXIT_FLAT"
    actionTitle2B = "🔴 【2B 出場】4H 收盤剛跌破 MA60 → 次 4H 開盤平倉"
    isUrgent2B = true
  }

  const sizing2B = calculateGlobal4HSizing({
    entryPrice: entryRef,
    stopDist: stopDist2B,
    product,
    propAccountUsd,
    riskPct: riskPct2B,
    cfdUsdPerPtPerLot,
  })

  let activeStopAlert2B = null
  const parsedStop2B = parseNum(activeStop2B)
  if (Number.isFinite(parsedStop2B) && parsedStop2B > 0) {
    if (liveLow <= parsedStop2B) {
      activeStopAlert2B = {
        triggered: true,
        activeStop: parsedStop2B,
        message: `🚨 【2B 觸及硬停損】最新低點 ${roundN(liveLow, 2)} ≤ 硬停損 ${parsedStop2B}，確認已平倉！`,
      }
      isUrgent2B = true
    } else {
      activeStopAlert2B = {
        triggered: false,
        activeStop: parsedStop2B,
        message: `🛡️ 2B 硬停損 ${parsedStop2B} 安全（距現價 +${roundN(livePrice - parsedStop2B, 2)} 點）`,
      }
    }
  }

  return {
    product,
    latestClosed4H: {
      tsMs: latest.tsMs,
      endMs: latest.endMs,
      globexDate: latest.globexDate,
      labelUtc: latest.labelUtc,
      labelTpe: latest.labelTpe,
      open: roundN(latest.open, product.priceDecimals),
      high: roundN(latest.high, product.priceDecimals),
      low: roundN(latest.low, product.priceDecimals),
      close: roundN(latest.close, product.priceDecimals),
      subBars: latest.subBars,
    },
    formingBar4H: formingBar4H
      ? {
          labelTpe: formingBar4H.labelTpe,
          open: roundN(formingBar4H.open, product.priceDecimals),
          high: roundN(formingBar4H.high, product.priceDecimals),
          low: roundN(formingBar4H.low, product.priceDecimals),
          close: roundN(formingBar4H.close, product.priceDecimals),
        }
      : null,
    dailyFilter,
    indicators4H: {
      ma60: roundN(ma60, product.priceDecimals),
      atr14: roundN(atr14, product.priceDecimals),
      atrPct: roundN((atr14 / latest.close) * 100, 2),
      prev20High: roundN(prev20High, product.priceDecimals),
      prev20Low: roundN(prev20Low, product.priceDecimals),
      distTo4hMa60Pts: roundN(latest.close - ma60, product.priceDecimals),
      distTo4hMa60Pct: roundN(((latest.close - ma60) / ma60) * 100, 2),
    },
    model2A: {
      name: "2A-突破 (3.0ATR)",
      signal: signal2A,
      isUrgent: isUrgent2A,
      actionTitle: actionTitle2A,
      actionDetail: actionDetail2A,
      entryRef: roundN(entryRef, product.priceDecimals),
      stopPrice: stopPrice2A,
      stopDist: stopDist2A,
      stopPct: stopPct2A,
      chandelier3AtrRef,
      exit20LowRef: roundN(prev20Low, product.priceDecimals),
      sizing: sizing2A,
      activeStopAlert: activeStopAlert2A,
    },
    model2B: {
      name: "2B-純MA60",
      signal: signal2B,
      isUrgent: isUrgent2B,
      actionTitle: actionTitle2B,
      entryRef: roundN(entryRef, product.priceDecimals),
      stopPrice: stopPrice2B,
      stopDist: stopDist2B,
      stopPct: stopPct2B,
      capRule: capRule2B,
      sizing: sizing2B,
      activeStopAlert: activeStopAlert2B,
    },
    warmupClosed4H: closedBars4H.length,
  }
}

async function fetchYahooChart(symbol, interval, range) {
  let lastErr = null
  for (const host of YAHOO_HOSTS) {
    const url = `${host}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${encodeURIComponent(interval)}&range=${encodeURIComponent(range)}&includePrePost=true`
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": UA,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(12000),
      })
      if (res.status === 429) {
        lastErr = new Error(`Yahoo ${symbol} ${interval} HTTP 429`)
        await new Promise((r) => setTimeout(r, 600))
        continue
      }
      if (!res.ok) {
        lastErr = new Error(`Yahoo ${symbol} ${interval} HTTP ${res.status}`)
        continue
      }
      const json = await res.json()
      const result = json?.chart?.result?.[0]
      if (!result || !Array.isArray(result.timestamp)) {
        lastErr = new Error(`Yahoo ${symbol} ${interval} empty chart`)
        continue
      }
      return result
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr || new Error(`Yahoo ${symbol} ${interval} unavailable`)
}

function parseYahooHourlyBars(chartResult) {
  const ts = chartResult.timestamp || []
  const q = chartResult.indicators?.quote?.[0] || {}
  const bars = []
  for (let i = 0; i < ts.length; i++) {
    const o = parseNum(q.open?.[i])
    const h = parseNum(q.high?.[i])
    const l = parseNum(q.low?.[i])
    const c = parseNum(q.close?.[i])
    const v = Math.max(0, parseNum(q.volume?.[i]) || 0)
    if (!Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c) || o <= 0 || c <= 0) {
      continue
    }
    bars.push({
      tsMs: ts[i] * 1000,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: v,
    })
  }
  return bars
}

function parseYahooDailyBars(chartResult) {
  const ts = chartResult.timestamp || []
  const q = chartResult.indicators?.quote?.[0] || {}
  const byDate = new Map()
  for (let i = 0; i < ts.length; i++) {
    const o = parseNum(q.open?.[i])
    const h = parseNum(q.high?.[i])
    const l = parseNum(q.low?.[i])
    const c = parseNum(q.close?.[i])
    if (!Number.isFinite(o) || !Number.isFinite(c) || o <= 0 || c <= 0) continue
    // Yahoo CME daily timestamps represent Eastern session date; format in UTC-5 (EST)
    const d = new Date(ts[i] * 1000 - 5 * 3600 * 1000)
    const dateStr = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
    byDate.set(dateStr, {
      date: dateStr,
      open: o,
      high: Number.isFinite(h) ? h : Math.max(o, c),
      low: Number.isFinite(l) ? l : Math.min(o, c),
      close: c,
    })
  }
  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date))
}

async function fetchInstrumentSeries(product) {
  const symbols = [product.symbol, product.fallbackSymbol].filter(Boolean)
  let lastErr = null
  for (const sym of symbols) {
    try {
      const h1Raw = await fetchYahooChart(sym, "1h", "60d")
      await new Promise((r) => setTimeout(r, 400))
      const d1Raw = await fetchYahooChart(sym, "1d", "1y")
      const bars1H = parseYahooHourlyBars(h1Raw)
      const bars1D = parseYahooDailyBars(d1Raw)
      if (bars1H.length >= 250 && bars1D.length >= 65) {
        return { usedSymbol: sym, bars1H, bars1D }
      }
      lastErr = new Error(`${sym} bars insufficient (1H=${bars1H.length}, 1D=${bars1D.length})`)
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr || new Error(`無法取得 ${product.id.toUpperCase()} 歷史行情`)
}

/**
 * 執行雙引擎海外 4H 掃描（MNQ/US100 ＋ MGC/XAUUSD）
 */
export async function runGlobal4HScan({
  instruments = ["mnq", "mgc"],
  propAccountUsd = 100000,
  riskPct2A = 0.5,
  riskPct2B = 0.35,
  mnqCfdUsdPerPt = null,
  mgcCfdUsdPerPt = null,
  mnqActiveStop2A = null,
  mgcActiveStop2A = null,
  mnqActiveStop2B = null,
  mgcActiveStop2B = null,
  nowMs = Date.now(),
} = {}) {
  const results = []
  const errors = []

  for (const rawId of instruments) {
    const id = String(rawId || "").trim().toLowerCase()
    const product = GLOBAL_4H_PRODUCTS[id]
    if (!product) continue
    try {
      const { usedSymbol, bars1H, bars1D } = await fetchInstrumentSeries(product)
      const { closedBars, formingBar } = resample1HToGlobex4H(bars1H, nowMs)
      const ev = evaluateGlobal4HInstrument({
        product,
        closedBars4H: closedBars,
        formingBar4H: formingBar,
        dailyBars: bars1D,
        propAccountUsd,
        riskPct2A,
        riskPct2B,
        cfdUsdPerPtPerLot: id === "mnq" ? mnqCfdUsdPerPt : mgcCfdUsdPerPt,
        activeStop2A: id === "mnq" ? mnqActiveStop2A : mgcActiveStop2A,
        activeStop2B: id === "mnq" ? mnqActiveStop2B : mgcActiveStop2B,
      })
      results.push({
        ...ev,
        dataSource: `Yahoo CME (${usedSymbol})`,
      })
    } catch (err) {
      errors.push({ id, error: err?.message || String(err) })
    }
    await new Promise((r) => setTimeout(r, 400))
  }

  return {
    ok: results.length > 0,
    version: "v3.0",
    strategyName: "Dual 4H 海外雙引擎（MNQ/US100 + MGC/XAUUSD · 10年 5/5 PASS）",
    scannedAt: formatTaipeiShort(nowMs),
    propAccountUsd,
    riskPct2A,
    riskPct2B,
    results,
    errors,
    hasUrgent2A: results.some((r) => r.model2A.isUrgent),
    hasUrgent2B: results.some((r) => r.model2B.isUrgent),
  }
}
