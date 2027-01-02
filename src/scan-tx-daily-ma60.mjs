/**
 * 台指期（TMF / MXF / TXF）日線 MA60 順勢波段掃描引擎（v2.0）
 *
 * 依據 2018–2026（9 年完整週期）零偷看未來、含真實成本實測唯一顯著正期望規則：
 * - 資料來源：日盤完成日 K（08:45–13:45），因果換月＋無跳空連續價差調整（不看夜盤）
 * - 交易方向：只做多（Long-Only），不做空
 * - 進場條件：日收盤價 > MA60 → 次一交易日日盤開盤價（08:45）進場
 * - 初始硬停損：Stop = 進場開盤價 - min(2.0 × 前一日 ATR14, 進場開盤價 × 5%)
 * - 出場條件（先停損、後收盤訊號）：
 *   1. 跳空跌破停損：當日開盤價 ≤ Stop → 以開盤價直接停損
 *   2. 盤中觸及停損：當日最低價 ≤ Stop → 以 Stop 價停損出場
 *   3. 趨勢結束出場：當日收盤價 < MA60 → 於次一交易日開盤價平倉
 */

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

export const DAILY_MA60_PRODUCTS = {
  tmf: {
    id: "tmf",
    cid: "TMF",
    finmindId: "TMF",
    fallbackFinmindId: "TX",
    pointValue: 10,
    label: "微型臺指期 TMF",
    roundTripCostPts: 13.2,
  },
  mxf: {
    id: "mxf",
    cid: "MXF",
    finmindId: "MTX",
    fallbackFinmindId: "TX",
    pointValue: 50,
    label: "小型臺指期 MXF",
    roundTripCostPts: 10.6,
  },
  txf: {
    id: "txf",
    cid: "TXF",
    finmindId: "TX",
    fallbackFinmindId: "TX",
    pointValue: 200,
    label: "臺股期貨 TXF",
    roundTripCostPts: 10.6,
  },
}

function pad2(n) {
  return n < 10 ? `0${n}` : `${n}`
}

function parseNum(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : NaN
}

function round1(v) {
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : null
}

function round2(v) {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null
}

function taipeiNow(nowMs = Date.now()) {
  const d = new Date(nowMs + 8 * 3600 * 1000)
  const yr = d.getUTCFullYear()
  const mo = d.getUTCMonth() + 1
  const da = d.getUTCDate()
  const hr = d.getUTCHours()
  const mi = d.getUTCMinutes()
  const sc = d.getUTCSeconds()
  return {
    iso: `${yr}-${pad2(mo)}-${pad2(da)} ${pad2(hr)}:${pad2(mi)}:${pad2(sc)} +08:00`,
    dateStr: `${yr}-${pad2(mo)}-${pad2(da)}`,
    hm: hr * 100 + mi,
    dow: d.getUTCDay(),
  }
}

async function fetchWithRetry(url, init, retries = 1, timeoutMs = 12000) {
  let lastErr
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
      if (res.ok || i === retries) return res
      lastErr = new Error(`HTTP ${res.status}`)
    } catch (err) {
      lastErr = err
    }
    await new Promise((r) => setTimeout(r, 300 * (i + 1)))
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

/**
 * 計算指定年月（YYYYMM）的第三個星期三日期字串（YYYY-MM-DD），為台指期月契約結算日。
 */
export function getThirdWednesdayDateStr(contractYYYYMM) {
  const s = String(contractYYYYMM || "")
  if (!/^\d{6}$/.test(s)) return null
  const year = Number(s.slice(0, 4))
  const month = Number(s.slice(4, 6))
  // UTC month is 0-indexed; find day-of-week of 1st of month
  const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay()
  // Wednesday is 3
  const offsetToFirstWed = (3 - firstDow + 7) % 7
  const thirdWedDay = 1 + offsetToFirstWed + 14
  return `${year}-${pad2(month)}-${pad2(thirdWedDay)}`
}

/**
 * 因果換月 ＋ Panama 向後價差調整（Back-Adjusted Continuous Day-Session Bars）
 *
 * 規則：
 * 1. 只保留日盤（trading_session === "position"）且為標準單月合約（6 碼 YYYYMM）。
 * 2. 因果換月：依「前一日成交量最高」與「結算日（第三個星期三）強制切換至次月合約」決定當日主力合約，
 *    不使用當日收盤成交量偷看換月。
 * 3. 換月當日以「前一日新舊合約收盤價差（若缺則用換月日開盤價差／收盤價差）」將所有歷史 K 棒往回平移，
 *    確保最新合約維持 100% 真實市場價格，且換月點不產生假跳空扭曲 MA60 與 ATR14。
 */
export function buildContinuousDayBars(rawRows) {
  const byDate = new Map()
  for (const row of rawRows || []) {
    if (row.trading_session && row.trading_session !== "position") continue
    const cdate = String(row.contract_date || "").trim()
    if (!/^\d{6}$/.test(cdate)) continue
    const o = parseNum(row.open)
    const h = parseNum(row.max ?? row.high)
    const l = parseNum(row.min ?? row.low)
    const c = parseNum(row.close)
    const v = Math.max(0, parseNum(row.volume) || 0)
    if (!Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c) || o <= 0 || c <= 0) {
      continue
    }
    const dt = String(row.date || "").trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dt)) continue
    if (!byDate.has(dt)) byDate.set(dt, new Map())
    byDate.get(dt).set(cdate, {
      date: dt,
      contract: cdate,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: v,
    })
  }

  const dates = Array.from(byDate.keys()).sort()
  if (dates.length === 0) return { bars: [], rolls: [] }

  const selected = []
  const rolls = []
  let activeContract = null

  for (let idx = 0; idx < dates.length; idx++) {
    const dt = dates[idx]
    const dayMap = byDate.get(dt)
    const contracts = Array.from(dayMap.keys()).sort()
    const prevMap = idx > 0 ? byDate.get(dates[idx - 1]) : null

    // Filter out contracts whose 3rd-Wednesday settlement date is <= dt
    const nonExpiring = contracts.filter((c) => {
      const settleDate = getThirdWednesdayDateStr(c)
      return !settleDate || dt < settleDate
    })
    const candidates = nonExpiring.length > 0 ? nonExpiring : contracts

    let chosen = null
    if (!activeContract) {
      // Initial day: pick nearest active non-expiring contract with highest volume
      chosen = candidates.slice().sort((a, b) => (dayMap.get(b)?.volume || 0) - (dayMap.get(a)?.volume || 0))[0]
    } else {
      const settleDate = getThirdWednesdayDateStr(activeContract)
      const mustRollByExpiry = Boolean(settleDate && dt >= settleDate)

      // Causal volume check using PREVIOUS trading day's volume (no lookahead!)
      let nextContractByPrevVol = null
      if (prevMap && !mustRollByExpiry) {
        const laterContracts = candidates.filter((c) => c > activeContract)
        const prevActiveVol = prevMap.get(activeContract)?.volume || 0
        for (const lc of laterContracts) {
          const prevLaterVol = prevMap.get(lc)?.volume || 0
          if (prevLaterVol > prevActiveVol) {
            nextContractByPrevVol = lc
            break
          }
        }
      }

      if (mustRollByExpiry) {
        const later = candidates.filter((c) => c > activeContract)
        chosen = later[0] || candidates[0]
      } else if (nextContractByPrevVol) {
        chosen = nextContractByPrevVol
      } else if (dayMap.has(activeContract)) {
        chosen = activeContract
      } else {
        const later = candidates.filter((c) => c > activeContract)
        chosen = later[0] || candidates[0]
      }
    }

    const bar = dayMap.get(chosen)
    if (!bar) continue

    if (activeContract && chosen !== activeContract) {
      // Compute roll spread (new - old) preferably from previous trading day's close
      const prevOld = prevMap?.get(activeContract)
      const prevNew = prevMap?.get(chosen)
      const todayOld = dayMap.get(activeContract)
      let gap = 0
      let gapMethod = "none"
      if (prevOld && prevNew) {
        gap = prevNew.close - prevOld.close
        gapMethod = "prev_close"
      } else if (todayOld) {
        gap = bar.open - todayOld.open
        gapMethod = "roll_open"
      }
      if (gap !== 0) {
        for (const prevBar of selected) {
          prevBar.open += gap
          prevBar.high += gap
          prevBar.low += gap
          prevBar.close += gap
        }
      }
      rolls.push({
        date: dt,
        from: activeContract,
        to: chosen,
        gap: round1(gap),
        gapMethod,
      })
    }

    activeContract = chosen
    selected.push({
      date: bar.date,
      contract: bar.contract,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
      isLiveToday: false,
    })
  }

  return { bars: selected, rolls }
}

/**
 * 計算日線 MA60（簡單移動平均）與 Wilder ATR14
 */
export function computeDailyIndicators(bars) {
  const n = bars.length
  const ma60 = new Array(n).fill(NaN)
  const tr = new Array(n).fill(NaN)
  const atr14 = new Array(n).fill(NaN)

  let sumClose = 0
  for (let i = 0; i < n; i++) {
    const b = bars[i]
    sumClose += b.close
    if (i >= 60) sumClose -= bars[i - 60].close
    if (i >= 59) ma60[i] = sumClose / 60

    const prevC = i > 0 ? bars[i - 1].close : b.close
    tr[i] = Math.max(b.high - b.low, Math.abs(b.high - prevC), Math.abs(b.low - prevC))

    if (i === 13) {
      let s = 0
      for (let k = 0; k <= 13; k++) s += tr[k]
      atr14[i] = s / 14
    } else if (i > 13) {
      atr14[i] = (atr14[i - 1] * 13 + tr[i]) / 14
    }
  }

  return { ma60, tr, atr14 }
}

/**
 * 計算初始硬停損：Stop = entryOpen - min(2.0 × prevDayAtr14, entryOpen × 5%)
 */
export function calculateInitialStop(entryOpen, prevDayAtr14) {
  if (!Number.isFinite(entryOpen) || entryOpen <= 0 || !Number.isFinite(prevDayAtr14) || prevDayAtr14 <= 0) {
    return null
  }
  const atr2xDist = 2.0 * prevDayAtr14
  const pct5Dist = entryOpen * 0.05
  const stopDist = Math.min(atr2xDist, pct5Dist)
  const stopPrice = Math.round(entryOpen - stopDist)
  const stopPct = (stopDist / entryOpen) * 100
  return {
    entryOpen: round1(entryOpen),
    prevAtr14: round1(prevDayAtr14),
    atr2xDist: round1(atr2xDist),
    pct5Dist: round1(pct5Dist),
    stopDist: round1(stopDist),
    stopPrice,
    stopPct: round2(stopPct),
    capRule: atr2xDist <= pct5Dist ? "2.0×ATR14" : "5% 硬上限",
  }
}

/**
 * 依帳戶本金、最大槓桿上限與單筆風險百分比計算合規口數
 */
export function calculatePositionSizing({
  entryPrice,
  stopDist,
  pointValue,
  capitalTwd = 1000000,
  maxLeverage = 2.0,
  riskPctPerTrade = 2.0,
}) {
  if (
    !Number.isFinite(entryPrice) ||
    entryPrice <= 0 ||
    !Number.isFinite(stopDist) ||
    stopDist <= 0 ||
    !Number.isFinite(pointValue) ||
    pointValue <= 0
  ) {
    return null
  }

  const notionalPerLot = entryPrice * pointValue
  const riskPerLotTwd = Math.round(stopDist * pointValue)
  const maxNotionalTwd = capitalTwd * maxLeverage
  const riskBudgetTwd = Math.round(capitalTwd * (riskPctPerTrade / 100))
  const riskBudget1PctTwd = Math.round(capitalTwd * 0.01)

  const maxLotsByLeverage = Math.floor(maxNotionalTwd / notionalPerLot)
  const maxLotsByRisk = Math.floor(riskBudgetTwd / riskPerLotTwd)
  const maxLotsBy1Pct = Math.floor(riskBudget1PctTwd / riskPerLotTwd)
  const recommendedLots = Math.max(0, Math.min(maxLotsByLeverage, maxLotsByRisk))

  const actualRiskTwd = recommendedLots * riskPerLotTwd
  const actualRiskPct = round2((actualRiskTwd / capitalTwd) * 100)
  const actualNotionalTwd = Math.round(recommendedLots * notionalPerLot)
  const actualLeverage = round2(actualNotionalTwd / capitalTwd)

  const oneLotRiskPct = round2((riskPerLotTwd / capitalTwd) * 100)
  const oneLotLeverage = round2(notionalPerLot / capitalTwd)

  return {
    capitalTwd,
    maxLeverage,
    riskPctPerTrade,
    pointValue,
    notionalPerLot: Math.round(notionalPerLot),
    riskPerLotTwd,
    riskBudgetTwd,
    maxLotsByLeverage,
    maxLotsByRisk,
    maxLotsBy1Pct,
    recommendedLots,
    actualRiskTwd,
    actualRiskPct,
    actualNotionalTwd,
    actualLeverage,
    oneLotRiskPct,
    oneLotLeverage,
    overRiskWarning: recommendedLots === 0,
  }
}

/**
 * 抓取 FinMind 日盤歷史日 K（預設往前抓 210 天以確保 ≥ 120 交易日暖機 MA60 與 ATR14）
 */
async function fetchFinMindFuturesDaily(dataId, lookbackDays = 210) {
  const startDt = new Date(Date.now() - lookbackDays * 86400 * 1000)
  const startStr = `${startDt.getUTCFullYear()}-${pad2(startDt.getUTCMonth() + 1)}-${pad2(startDt.getUTCDate())}`
  const url = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanFuturesDaily&data_id=${encodeURIComponent(dataId)}&start_date=${startStr}`
  const res = await fetchWithRetry(url, { headers: { "User-Agent": UA } }, 1, 12000)
  if (!res.ok) throw new Error(`FinMind ${dataId} HTTP ${res.status}`)
  const json = await res.json()
  if (json?.status !== 200 || !Array.isArray(json?.data)) {
    throw new Error(`FinMind ${dataId}: ${json?.msg || "empty"}`)
  }
  return json.data
}

/**
 * 抓取臺灣期貨交易所 TAIFEX MIS 日盤即時報價（僅 MarketType="0" 日盤，不混夜盤）
 */
async function fetchTaifexDayFrontQuote(cid) {
  const res = await fetchWithRetry(
    "https://mis.taifex.com.tw/futures/api/getQuoteList",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": UA },
      body: JSON.stringify({
        MarketType: "0",
        SymbolType: "F",
        KindID: "1",
        CID: cid,
        ExpireMonth: "",
        RowSize: "全部",
        PageNo: "",
        SortColumn: "",
        AscDesc: "A",
      }),
    },
    1,
    9000
  )
  if (!res.ok) throw new Error(`TAIFEX MIS ${cid} HTTP ${res.status}`)
  const json = await res.json()
  const list = json?.RtData?.QuoteList || []
  const monthlyRe = new RegExp(`^${cid}[A-L]\\d-F$`)
  const monthly = list.filter((q) => typeof q.SymbolID === "string" && monthlyRe.test(q.SymbolID))
  const pool = monthly.length > 0 ? monthly : list.filter((q) => typeof q.SymbolID === "string" && q.SymbolID.endsWith("-F"))
  if (pool.length === 0) return null
  // Sort by highest day-session volume; fallback to nearest symbol
  const front = pool
    .slice()
    .sort((a, b) => (parseNum(b.CTotalVolume) || 0) - (parseNum(a.CTotalVolume) || 0))[0]
  const cDateRaw = String(front.CDate || "")
  if (!/^\d{8}$/.test(cDateRaw)) return null
  const date = `${cDateRaw.slice(0, 4)}-${cDateRaw.slice(4, 6)}-${cDateRaw.slice(6, 8)}`
  const open = parseNum(front.COpenPrice)
  const high = parseNum(front.CHighPrice)
  const low = parseNum(front.CLowPrice)
  const close = parseNum(front.CLastPrice)
  const refPrice = parseNum(front.CRefPrice)
  const volume = Math.max(0, parseNum(front.CTotalVolume) || 0)
  if (!Number.isFinite(open) || !Number.isFinite(close) || open <= 0 || close <= 0) return null
  return {
    symbolId: front.SymbolID,
    dispName: front.DispCName || cid,
    date,
    time: front.CTime || "",
    open,
    high: Number.isFinite(high) && high > 0 ? high : Math.max(open, close),
    low: Number.isFinite(low) && low > 0 ? low : Math.min(open, close),
    close,
    refPrice: Number.isFinite(refPrice) && refPrice > 0 ? refPrice : close,
    diff: round1(parseNum(front.CDiff) || close - (Number.isFinite(refPrice) ? refPrice : close)),
    diffRate: round2(parseNum(front.CDiffRate) || 0),
    volume,
    bid1: parseNum(front.CBidPrice1) || null,
    ask1: parseNum(front.CAskPrice1) || null,
  }
}

/**
 * 將 TAIFEX SymbolID（例如 TMFA7-F、MXFL6-F）解碼為 6 碼合約年月（例如 202701、202612）
 */
export function decodeTaifexContractYYYYMM(symbolId, refDateStr) {
  const m = String(symbolId || "").match(/([A-L])(\d)-(?:F|M)$/i)
  if (!m) return null
  const monthIdx = m[1].toUpperCase().charCodeAt(0) - 64 // A=1 .. L=12
  const digit = Number(m[2])
  const refYear = Number(String(refDateStr || "").slice(0, 4)) || new Date().getUTCFullYear()
  // Pick year closest to refYear (typically refYear or refYear + 1) matching the last digit
  let bestYear = refYear
  let bestDiff = Infinity
  for (let y = refYear - 1; y <= refYear + 9; y++) {
    if (y % 10 === digit) {
      const diff = Math.abs(y - refYear)
      if (diff < bestDiff) {
        bestDiff = diff
        bestYear = y
      }
    }
  }
  return `${bestYear}${pad2(monthIdx)}`
}

/**
 * 合併 TAIFEX 當日日盤即時 K 棒（若恰逢結算日已換月，先以昨日新舊合約價差或今日參考價平滑調整歷史 K 棒）
 */
export function mergeLiveDayBar(bars, liveDay, rawRows = null) {
  if (!liveDay || !Array.isArray(bars) || bars.length === 0) return bars.slice()
  const out = bars.map((b) => ({ ...b }))
  const last = out[out.length - 1]
  const liveYYYYMM = decodeTaifexContractYYYYMM(liveDay.symbolId, liveDay.date)

  if (liveDay.date > last.date) {
    if (liveYYYYMM && /^\d{6}$/.test(String(last.contract || "")) && liveYYYYMM !== last.contract) {
      let gap = 0
      if (Array.isArray(rawRows)) {
        const prevNew = rawRows.find(
          (r) =>
            r.date === last.date &&
            String(r.contract_date) === liveYYYYMM &&
            (!r.trading_session || r.trading_session === "position") &&
            parseNum(r.close) > 0
        )
        if (prevNew) {
          gap = parseNum(prevNew.close) - last.close
        }
      }
      if (gap === 0 && Number.isFinite(liveDay.refPrice) && liveDay.refPrice > 0) {
        gap = liveDay.refPrice - last.close
      }
      if (gap !== 0) {
        for (const prevBar of out) {
          prevBar.open += gap
          prevBar.high += gap
          prevBar.low += gap
          prevBar.close += gap
        }
      }
    }
    out.push({
      date: liveDay.date,
      contract: liveYYYYMM || liveDay.symbolId,
      open: liveDay.open,
      high: liveDay.high,
      low: liveDay.low,
      close: liveDay.close,
      volume: liveDay.volume,
      isLiveToday: true,
    })
  } else if (liveDay.date === last.date) {
    out[out.length - 1] = {
      ...last,
      open: liveDay.open,
      high: liveDay.high,
      low: liveDay.low,
      close: liveDay.close,
      volume: liveDay.volume,
      isLiveToday: true,
    }
  }
  return out
}

/**
 * 綜合評估日線 MA60 訊號狀態（支援收盤確認 / 開盤停損鎖定 / 持倉停損檢核）
 */
export function evaluateDailyMA60(
  bars,
  {
    product = DAILY_MA60_PRODUCTS.tmf,
    capitalTwd = 1000000,
    maxLeverage = 2.0,
    riskPctPerTrade = 2.0,
    activeStopPrice = null,
    activeEntryPrice = null,
    phase = "close_confirm", // "close_confirm" | "open_lock" | "status"
  } = {}
) {
  if (!Array.isArray(bars) || bars.length < 62) {
    throw new Error(`歷史日 K 數量不足（目前 ${bars?.length ?? 0} 根，需至少 62 根以計算 MA60）`)
  }

  const { ma60, atr14 } = computeDailyIndicators(bars)
  const i = bars.length - 1
  const latest = bars[i]
  const prev = bars[i - 1]
  const latestMa60 = ma60[i]
  const prevMa60 = ma60[i - 1]
  const latestAtr14 = atr14[i]
  const prevAtr14 = atr14[i - 1]

  const isAboveMa60 = latest.close > latestMa60
  const prevWasAboveMa60 = prev.close > prevMa60
  const distToMa60Pts = round1(latest.close - latestMa60)
  const distToMa60Pct = round2(((latest.close - latestMa60) / latestMa60) * 100)

  // Determine canonical end-of-day action (for next trading day's 08:45 open)
  let eodSignal = "STAY_FLAT"
  let eodActionTitle = "⚪ 空手觀望（收盤續低於 MA60）"
  let eodActionDetail = "收盤價位於 MA60 下方。嚴守 Long-Only 紀律：維持空手、禁止做空、禁止賣出賣權（Sell Put）、禁止左側抄底。"

  if (!prevWasAboveMa60 && isAboveMa60) {
    eodSignal = "ENTER_LONG_NEXT_OPEN"
    eodActionTitle = "🟢 【新多頭進場訊號】收盤剛站上 MA60 → 明日 08:45 開盤做多"
    eodActionDetail =
      "今日日盤收盤正式站上 MA60！依 9 年實測規則，於明日日盤開盤價（08:45）進場做多，並以明日實際開盤價鎖定初始硬停損（2×今日ATR14 與 5% 取小值）。"
  } else if (prevWasAboveMa60 && isAboveMa60) {
    eodSignal = "HOLD_LONG"
    eodActionTitle = "🟢 【多頭趨勢續抱】收盤續站 MA60 之上"
    eodActionDetail =
      "收盤維持在 MA60 上方。已有倉位者續抱並守住初始硬停損；若目前空手且要啟動本系統，明日 08:45 日盤開盤可順勢進場做多並鎖定新硬停損。"
  } else if (prevWasAboveMa60 && !isAboveMa60) {
    eodSignal = "EXIT_LONG_NEXT_OPEN"
    eodActionTitle = "🔴 【趨勢結束出場訊號】收盤跌破 MA60 → 明日 08:45 開盤平倉"
    eodActionDetail =
      "今日日盤收盤正式跌破 MA60！持有多單者於明日 08:45 日盤開盤市價平倉落袋／離場，轉回空手觀望（不反手做空）。"
  }

  // Preview plan for NEXT open (using today's close as estimated open, today's ATR14 as PrevDay ATR14)
  const nextOpenStopPlan = calculateInitialStop(latest.close, latestAtr14)
  const nextOpenSizing = nextOpenStopPlan
    ? calculatePositionSizing({
        entryPrice: latest.close,
        stopDist: nextOpenStopPlan.stopDist,
        pointValue: product.pointValue,
        capitalTwd,
        maxLeverage,
        riskPctPerTrade,
      })
    : null

  // Open-lock plan for TODAY's actual open (using yesterday's ATR14 and today's real open!)
  const todayOpenStopPlan = calculateInitialStop(latest.open, prevAtr14)
  const todayOpenSizing = todayOpenStopPlan
    ? calculatePositionSizing({
        entryPrice: latest.open,
        stopDist: todayOpenStopPlan.stopDist,
        pointValue: product.pointValue,
        capitalTwd,
        maxLeverage,
        riskPctPerTrade,
      })
    : null

  // Optional active position stop check (if user configured MA60_ACTIVE_STOP)
  let activeStopAlert = null
  const parsedStop = parseNum(activeStopPrice)
  const parsedEntry = parseNum(activeEntryPrice)
  if (Number.isFinite(parsedStop) && parsedStop > 0) {
    if (latest.open <= parsedStop) {
      activeStopAlert = {
        triggered: true,
        type: "GAP_STOP",
        activeStop: parsedStop,
        activeEntry: Number.isFinite(parsedEntry) && parsedEntry > 0 ? parsedEntry : null,
        exitRefPrice: latest.open,
        message: `🚨 【跳空觸發硬停損】今日開盤 ${latest.open} ≤ 停損價 ${parsedStop}！依規則須立刻以開盤市價全數停損離場，絕不凹單！`,
      }
    } else if (latest.low <= parsedStop) {
      activeStopAlert = {
        triggered: true,
        type: "INTRADAY_STOP",
        activeStop: parsedStop,
        activeEntry: Number.isFinite(parsedEntry) && parsedEntry > 0 ? parsedEntry : null,
        exitRefPrice: parsedStop,
        message: `🚨 【盤中觸及硬停損】今日最低價 ${latest.low} ≤ 停損價 ${parsedStop}！請確認 MIT 硬停損單已成交出場，並將 MA60_ACTIVE_STOP 清空。`,
      }
    } else {
      const bufferPts = round1(latest.close - parsedStop)
      activeStopAlert = {
        triggered: false,
        type: "SAFE",
        activeStop: parsedStop,
        activeEntry: Number.isFinite(parsedEntry) && parsedEntry > 0 ? parsedEntry : null,
        bufferPts,
        unrealizedPts:
          Number.isFinite(parsedEntry) && parsedEntry > 0 ? round1(latest.close - parsedEntry) : null,
        message: `🛡️ 持倉硬停損 ${parsedStop} 尚安全（現價距停損緩衝 +${bufferPts} 點）`,
      }
    }
  }

  return {
    phase,
    product,
    latestBar: {
      date: latest.date,
      contract: latest.contract,
      open: round1(latest.open),
      high: round1(latest.high),
      low: round1(latest.low),
      close: round1(latest.close),
      volume: Math.round(latest.volume || 0),
      isLiveToday: Boolean(latest.isLiveToday),
    },
    prevBar: {
      date: prev.date,
      open: round1(prev.open),
      high: round1(prev.high),
      low: round1(prev.low),
      close: round1(prev.close),
      ma60: round1(prevMa60),
      atr14: round1(prevAtr14),
      wasAboveMa60: prevWasAboveMa60,
    },
    indicators: {
      ma60: round1(latestMa60),
      atr14: round1(latestAtr14),
      atrPct: round2((latestAtr14 / latest.close) * 100),
      distToMa60Pts,
      distToMa60Pct,
      isAboveMa60,
      prevWasAboveMa60,
      prevMa60: round1(prevMa60),
      prevAtr14: round1(prevAtr14),
    },
    eodSignal,
    eodActionTitle,
    eodActionDetail,
    nextOpenStopPlan,
    nextOpenSizing,
    todayOpenStopPlan,
    todayOpenSizing,
    activeStopAlert,
    warmupBars: bars.length,
  }
}

/**
 * 完整執行一次台指期日線 MA60 掃描（FinMind 歷史日盤連續契約 ＋ TAIFEX 當日日盤即時報價）
 */
export async function runDailyMA60Scan({
  market = "tmf",
  capitalTwd = 1000000,
  maxLeverage = 2.0,
  riskPctPerTrade = 2.0,
  activeStopPrice = null,
  activeEntryPrice = null,
  phase = "close_confirm",
  allowTaifexLive = true,
} = {}) {
  const key = String(market || "tmf").trim().toLowerCase()
  const product = DAILY_MA60_PRODUCTS[key] || DAILY_MA60_PRODUCTS.tmf
  const clock = taipeiNow()

  // 1. Fetch FinMind day-session history (fallback to TX if TMF/MTX has too few bars)
  let rawRows = []
  let histSourceId = product.finmindId
  try {
    rawRows = await fetchFinMindFuturesDaily(product.finmindId, 210)
  } catch (err) {
    if (product.fallbackFinmindId && product.fallbackFinmindId !== product.finmindId) {
      histSourceId = product.fallbackFinmindId
      rawRows = await fetchFinMindFuturesDaily(product.fallbackFinmindId, 210)
    } else {
      throw err
    }
  }

  let { bars, rolls } = buildContinuousDayBars(rawRows)
  if (bars.length < 65 && product.fallbackFinmindId && histSourceId !== product.fallbackFinmindId) {
    histSourceId = product.fallbackFinmindId
    rawRows = await fetchFinMindFuturesDaily(product.fallbackFinmindId, 210)
    ;({ bars, rolls } = buildContinuousDayBars(rawRows))
  }

  // 2. Optionally merge TAIFEX live day-session bar (fails gracefully on Cloudflare Workers if 520)
  let liveQuote = null
  let liveQuoteNote = "FinMind 已結算日盤基準"
  if (allowTaifexLive) {
    try {
      liveQuote = await fetchTaifexDayFrontQuote(product.cid)
      if (liveQuote) {
        bars = mergeLiveDayBar(bars, liveQuote, rawRows)
        liveQuoteNote = `TAIFEX MIS 日盤即時 (${liveQuote.symbolId} ${liveQuote.date} ${liveQuote.time})`
      }
    } catch (err) {
      liveQuoteNote = `FinMind 日盤資料（TAIFEX 即時略過：${err?.message || "unavailable"}）`
    }
  }

  const evaluation = evaluateDailyMA60(bars, {
    product,
    capitalTwd,
    maxLeverage,
    riskPctPerTrade,
    activeStopPrice,
    activeEntryPrice,
    phase,
  })

  return {
    ok: true,
    version: "v2.0",
    strategyName: "台指期日線 MA60 順勢波段（9年實測 PF 2.43 · Long-Only）",
    scannedAt: clock.iso,
    histSourceId,
    liveQuote,
    liveQuoteNote,
    recentRolls: rolls.slice(-3),
    ...evaluation,
  }
}
