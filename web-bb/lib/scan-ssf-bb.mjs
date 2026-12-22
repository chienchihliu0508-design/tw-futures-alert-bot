/**
 * Taiwan Single-Stock Futures (SSF) + TX Multi-Horizon Bollinger Hysteresis Scanner
 *
 * Data sources (100% official TAIFEX — zero FinMind API quota dependency):
 * - Live intraday quotes & directory: https://mis.taifex.com.tw/futures/api/getQuoteList
 * - 7-month historical daily OHLCV (all contracts): https://www.taifex.com.tw/cht/3/futDataDown
 *
 * Strategy rules (empirically verified 2016-2026 & 2024-2026 real TAIFEX contracts):
 * - Panama backward rollover adjustment (deterministic roll strictly before 3rd Wednesday).
 * - Multi-Horizon Per-Horizon Long-Only Hysteresis: L in {20, 50, 100}, k = 1.0 sigma.
 *     * Close > MA(L) + 1.0 * SD(L) -> horizon state = +1 (LONG)
 *     * Close < MA(L) - 1.0 * SD(L) -> horizon state =  0 (FLAT)
 *     * Inside [MA - 1.0*SD, MA + 1.0*SD] -> HOLD prior state (anti-whipsaw buffer)
 * - Strictly causal execution SOP: confirm at day T close (13:20 pre-close / 13:45 close),
 *   execute at day T+1 open.
 */

import {
  DEFAULT_CAPITAL_NTD,
  DEFAULT_RISK_PCT,
  computeSSFRiskPlan,
  inferSSFContractSpec,
} from "./risk-sizing.mjs";

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const BB_HORIZONS = [20, 50, 100];
export const BB_K = 1.0;

export const CORE_UNIVERSE = [
  { cid: "TX", stockId: "TAIEX", name: "台指期 / 微台", sector: "大盤指數", kindId: "1", defaultShares: 10, miniHint: "微台 TMF (10元/點) · 小台 MTX (50元/點)" },
  { cid: "CDF", stockId: "2330", name: "台積電期", sector: "半導體", kindId: "4", defaultShares: 2000, miniHint: "高價股可改用小型台積電期 QFF (100股)" },
  { cid: "DHF", stockId: "2317", name: "鴻海期", sector: "AI 伺服器", kindId: "4", defaultShares: 2000 },
  { cid: "CCF", stockId: "2303", name: "聯電期", sector: "半導體", kindId: "4", defaultShares: 2000 },
  { cid: "DVF", stockId: "2454", name: "聯發科期", sector: "半導體", kindId: "4", defaultShares: 2000, miniHint: "高價股可改用小型聯發科期 (100股)" },
  { cid: "DKF", stockId: "2382", name: "廣達期", sector: "AI 伺服器", kindId: "4", defaultShares: 2000 },
  { cid: "DXF", stockId: "3231", name: "緯創期", sector: "AI 伺服器", kindId: "4", defaultShares: 2000 },
  { cid: "CYF", stockId: "2408", name: "南亞科期", sector: "記憶體", kindId: "4", defaultShares: 2000 },
  { cid: "FZF", stockId: "2344", name: "華邦電期", sector: "記憶體", kindId: "4", defaultShares: 2000 },
  { cid: "LXF", stockId: "2327", name: "國巨期", sector: "被動元件", kindId: "4", defaultShares: 2000, miniHint: "高價股可改用小型期 (100股)" },
  { cid: "FRF", stockId: "2308", name: "台達電期", sector: "電源／AI", kindId: "4", defaultShares: 2000, miniHint: "高價股可改用小型台達電期 (100股)" },
  { cid: "CKF", stockId: "2882", name: "國泰金期", sector: "金融", kindId: "4", defaultShares: 2000 },
  { cid: "CZF", stockId: "2603", name: "長榮期", sector: "航運", kindId: "4", defaultShares: 2000 },
  { cid: "HSF", stockId: "2618", name: "長榮航期", sector: "航運", kindId: "4", defaultShares: 2000 },
  { cid: "CAF", stockId: "1303", name: "南亞期", sector: "傳產電子", kindId: "4", defaultShares: 2000 },
  { cid: "NYF", stockId: "0050", name: "台灣50 ETF期", sector: "大盤 ETF", kindId: "5", defaultShares: 10000 },
];

const CORE_BY_CID = new Map(CORE_UNIVERSE.map((d) => [d.cid, d]));

const HIST_CACHE_TTL_MS = 60 * 60 * 1000; // 60 min warm cache
let bulkHistCache = { ts: 0, dateKey: "", byCid: null };

function pad2(n) {
  return n < 10 ? `0${n}` : `${n}`;
}

function parseNum(v) {
  if (v == null || v === "" || v === "-") return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

function round2(v) {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

function cleanContractName(raw) {
  return String(raw || "")
    .replace(/\d{3,4}$/, "")
    .replace(/期貨$/, "期")
    .trim();
}

export function getTaipeiNow(nowMs = Date.now()) {
  const d = new Date(nowMs + 8 * 3600 * 1000);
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
    yr,
    mo,
    da,
    iso: `${yr}-${pad2(mo)}-${pad2(da)}T${pad2(hr)}:${pad2(mi)}:00+08:00`,
    dateStr: `${yr}-${pad2(mo)}-${pad2(da)}`,
    hm,
    weekday: wd,
    isDayOpen,
    isPreCloseWindow,
  };
}

/**
 * Deterministic 3rd Wednesday of YYYYMM contract month as YYYY-MM-DD string.
 */
export function thirdWednesdayIso(ym) {
  const y = Number(ym.slice(0, 4));
  const m = Number(ym.slice(4, 6));
  const firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay(); // 0=Sun..3=Wed
  const firstWed = 1 + ((3 - firstDow + 7) % 7);
  const thirdWed = firstWed + 14;
  return `${y}-${pad2(m)}-${pad2(thirdWed)}`;
}

async function fetchWithRetry(url, init, retries = 2, timeoutMs = 18000) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok || i === retries) return res;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 300 * (i + 1)));
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * Build last `monthsBack` calendar month query pairs (YYYY/MM/DD) up to today Taipei date.
 */
function buildMonthChunks(clock, monthsBack = 7) {
  const chunks = [];
  const endY = clock.yr;
  const endM = clock.mo;
  const endD = clock.da;
  for (let offset = monthsBack - 1; offset >= 0; offset--) {
    let m = endM - offset;
    let y = endY;
    while (m <= 0) {
      m += 12;
      y -= 1;
    }
    const startStr = `${y}/${pad2(m)}/01`;
    let lastDay;
    if (y === endY && m === endM) {
      lastDay = endD;
    } else {
      lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    }
    const endStr = `${y}/${pad2(m)}/${pad2(lastDay)}`;
    chunks.push([startStr, endStr]);
  }
  return chunks;
}

/**
 * Fetch 7 months of official TAIFEX day-session single-month daily bars for ALL futures contracts.
 * Cached in memory for 60 minutes (historical closed bars update once daily after 13:45).
 */
export async function fetchTaifexBulkHistory(clock = getTaipeiNow(), monthsBack = 7) {
  const now = Date.now();
  if (
    bulkHistCache.byCid &&
    bulkHistCache.dateKey === clock.dateStr &&
    now - bulkHistCache.ts < HIST_CACHE_TTL_MS
  ) {
    return bulkHistCache.byCid;
  }

  const dec = new TextDecoder("big5");
  const chunks = buildMonthChunks(clock, monthsBack);
  const byCid = new Map(); // cid -> Map<dateIso, Map<contractDate, bar>>

  const results = await Promise.all(
    chunks.map(async ([s, e]) => {
      const body = new URLSearchParams({
        down_type: "1",
        commodity_id: "all",
        queryStartDate: s,
        queryEndDate: e,
      }).toString();
      const res = await fetchWithRetry(
        "https://www.taifex.com.tw/cht/3/futDataDown",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": UA,
          },
          body,
        },
        2,
        22000
      );
      if (!res.ok) return "";
      const buf = await res.arrayBuffer();
      return dec.decode(buf);
    })
  );

  for (const txt of results) {
    if (!txt || !txt.includes("交易日期")) continue;
    const lines = txt.split(/\r?\n/);
    for (let i = 1; i < lines.length; i++) {
      const ln = lines[i];
      if (!ln) continue;
      const cols = ln.split(",");
      if (cols.length < 18) continue;
      if (cols[17].trim() !== "一般") continue;
      const cdate = cols[2].trim();
      if (!/^\d{6}$/.test(cdate)) continue;
      const cid = cols[1].trim().toUpperCase();
      if (!cid) continue;
      const o = parseNum(cols[3]);
      const h = parseNum(cols[4]);
      const l = parseNum(cols[5]);
      const c = parseNum(cols[6]);
      if (!Number.isFinite(o) || !Number.isFinite(c) || o <= 0 || c <= 0) continue;
      const v = Math.max(0, parseNum(cols[9]) || 0);
      const dt = cols[0].trim().replace(/\//g, "-");

      let dateMap = byCid.get(cid);
      if (!dateMap) {
        dateMap = new Map();
        byCid.set(cid, dateMap);
      }
      let cmap = dateMap.get(dt);
      if (!cmap) {
        cmap = new Map();
        dateMap.set(dt, cmap);
      }
      cmap.set(cdate, {
        date: dt,
        contractDate: cdate,
        open: o,
        high: Number.isFinite(h) && h > 0 ? h : Math.max(o, c),
        low: Number.isFinite(l) && l > 0 ? l : Math.min(o, c),
        close: c,
        volume: v,
      });
    }
  }

  if (byCid.size > 0) {
    bulkHistCache = { ts: Date.now(), dateKey: clock.dateStr, byCid };
  }
  return byCid;
}

/**
 * Deterministic Panama backward rollover adjustment matching tw-tide-research:
 * Active contract on date `dt` is the earliest 6-digit contract with dt < thirdWednesday(cdate).
 * On rollovers, shift all prior adjusted bars by same-day (newClose - oldClose) spread.
 */
export function buildPanamaContinuous(dateContractMap) {
  if (!dateContractMap || dateContractMap.size === 0) {
    return { bars: [], rolloverCount: 0 };
  }
  const dates = Array.from(dateContractMap.keys()).sort((a, b) => a.localeCompare(b));
  const rawBars = [];
  const expiryCache = new Map();
  const getExp = (cm) => {
    let e = expiryCache.get(cm);
    if (!e) {
      e = thirdWednesdayIso(cm);
      expiryCache.set(cm, e);
    }
    return e;
  };

  for (const dt of dates) {
    const cmap = dateContractMap.get(dt);
    if (!cmap || cmap.size === 0) continue;
    const cands = Array.from(cmap.keys()).sort((a, b) => a.localeCompare(b));
    let active = cands.find((cm) => dt < getExp(cm));
    if (!active) active = cands[0];
    const bar = cmap.get(active);
    if (!bar) continue;
    rawBars.push({ ...bar, allMap: cmap });
  }

  const bars = rawBars.map((b) => ({
    date: b.date,
    contractDate: b.contractDate,
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    rawClose: b.close,
    rawOpen: b.open,
    volume: b.volume,
  }));

  let rolloverCount = 0;
  for (let i = 1; i < rawBars.length; i++) {
    const prevC = rawBars[i - 1].contractDate;
    const currC = rawBars[i].contractDate;
    if (currC !== prevC) {
      const prevSameDayNew = rawBars[i - 1].allMap.get(currC);
      let gap = null;
      if (prevSameDayNew && Number.isFinite(prevSameDayNew.close) && prevSameDayNew.close > 0) {
        gap = prevSameDayNew.close - rawBars[i - 1].close;
      } else if (Number.isFinite(rawBars[i].open) && rawBars[i - 1].close > 0) {
        gap = rawBars[i].open - rawBars[i - 1].close;
      }
      if (gap !== null && Math.abs(gap) > 0 && Math.abs(gap) / rawBars[i - 1].close < 0.25) {
        for (let j = 0; j < i; j++) {
          bars[j].open += gap;
          bars[j].high += gap;
          bars[j].low += gap;
          bars[j].close += gap;
        }
        rolloverCount += 1;
      }
    }
  }

  return { bars, rolloverCount };
}

/**
 * Fetch live TAIFEX MIS quotes for SSFs (KindID 4, 5, 8) + Index Futures (KindID 1 for TX).
 */
export async function fetchTaifexLiveQuoteMap() {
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
        RowSize: "全部",
        PageNo: "",
        SortColumn: "",
        AscDesc: "A",
      }),
    });
    if (!res.ok) return [];
    const json = await res.json();
    return (json?.RtData?.QuoteList ?? []).map((q) => ({ ...q, _kindId: kindId }));
  };

  const [list1, list4, list5, list8] = await Promise.all([
    fetchKind("1"),
    fetchKind("4"),
    fetchKind("5"),
    fetchKind("8"),
  ]);

  const all = [...list1, ...list4, ...list5, ...list8];
  const spotByCid = new Map();
  const frontByCid = new Map();
  const cidsByStockId = new Map();

  for (const q of all) {
    const sid = String(q.SymbolID || "");
    if (sid.endsWith("-S") || sid.endsWith("-E")) {
      const cidSpot = sid.slice(0, sid.indexOf("-"));
      spotByCid.set(cidSpot, q);
      if (cidSpot === "TXF") spotByCid.set("TX", q);
      continue;
    }
    if (!sid.endsWith("-F") || sid.length < 7) continue;
    let cid = sid.slice(0, 3);
    // TXF monthly contracts map to historical commodity_id "TX"
    if (q._kindId === "1") {
      if (!/^TXF[A-L]\d-F$/.test(sid)) continue;
      cid = "TX";
    }
    const vol = parseNum(q.CTotalVolume) || 0;
    const prev = frontByCid.get(cid);
    if (!prev || vol > (parseNum(prev.CTotalVolume) || 0)) {
      frontByCid.set(cid, q);
    }
  }

  const directory = [];
  for (const [cid, q] of frontByCid.entries()) {
    if (cid === "TX") continue; // keep SSF directory clean; TX is injected via CORE_UNIVERSE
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

export function mergeLiveTodayBar(bars, liveQ) {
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

  const out = bars.map((b) => ({ ...b }));
  const last = out[out.length - 1];
  const liveBar = {
    date: liveDate,
    contractDate: last?.contractDate || "",
    open: o,
    high: Number.isFinite(h) && h > 0 ? h : Math.max(o, c),
    low: Number.isFinite(l) && l > 0 ? l : Math.min(o, c),
    close: c,
    rawClose: c,
    rawOpen: o,
    volume: v,
    isLiveToday: true,
  };
  if (!last || liveDate > last.date) {
    out.push(liveBar);
  } else if (liveDate === last.date) {
    out[out.length - 1] = { ...last, ...liveBar };
  }
  return out;
}

/**
 * Pure causal Bollinger Hysteresis series for one horizon L and threshold k (Long-Only: 0 / 1).
 */
export function computeHorizonHysteresis(closes, win, k = BB_K) {
  const n = closes.length;
  const ma = new Array(n).fill(NaN);
  const sd = new Array(n).fill(NaN);
  const up = new Array(n).fill(NaN);
  const dn = new Array(n).fill(NaN);
  const state = new Array(n).fill(0);
  const flips = new Array(n).fill(null); // "BUY" | "EXIT" | null

  let st = 0;
  for (let i = win - 1; i < n; i++) {
    let sum = 0;
    for (let j = i - win + 1; j <= i; j++) sum += closes[j];
    const m = sum / win;
    let sq = 0;
    for (let j = i - win + 1; j <= i; j++) {
      const diff = closes[j] - m;
      sq += diff * diff;
    }
    const s = Math.sqrt(sq / win);
    ma[i] = m;
    sd[i] = s;
    up[i] = m + k * s;
    dn[i] = m - k * s;

    const prevSt = st;
    if (s > 1e-12) {
      if (closes[i] > up[i]) st = 1;
      else if (closes[i] < dn[i]) st = 0;
    }
    state[i] = st;
    if (i >= win && st !== prevSt) {
      flips[i] = st === 1 ? "BUY" : "EXIT";
    }
  }
  return { win, k, ma, sd, up, dn, state, flips };
}

export const CAPITAL_MIN_NTD = 100_000;
export const CAPITAL_MAX_NTD = 500_000_000;
export const RISK_PCT_MIN = 0.002; // 0.2%
export const RISK_PCT_MAX = 0.05;  // 5.0%

/**
 * Strict validation for capital & riskPct (used by both API handler and scanner core).
 * Omitted (undefined / null) uses safe defaults; explicit empty/0/negative/NaN/out-of-range is REJECTED.
 */
export function validateRiskParams({ capital, riskPct } = {}) {
  let capitalNtd = DEFAULT_CAPITAL_NTD;
  if (capital !== undefined && capital !== null) {
    const rawCap = typeof capital === "string" ? capital.trim() : capital;
    if (rawCap === "") {
      return { ok: false, error: "帳戶本金不可空白（需介於 NT$100,000 ～ NT$500,000,000）。" };
    }
    const n = Number(rawCap);
    if (!Number.isFinite(n) || n <= 0) {
      return { ok: false, error: `帳戶本金無效（輸入：${rawCap}），禁止以 0 或負數送出。` };
    }
    if (n < CAPITAL_MIN_NTD || n > CAPITAL_MAX_NTD) {
      return {
        ok: false,
        error: `帳戶本金超出允許範圍（需介於 NT$${CAPITAL_MIN_NTD.toLocaleString()} ～ NT$${CAPITAL_MAX_NTD.toLocaleString()}）。`,
      };
    }
    capitalNtd = n;
  }

  let resolvedRiskPct = 0.01;
  if (riskPct !== undefined && riskPct !== null) {
    const rawRisk = typeof riskPct === "string" ? riskPct.trim() : riskPct;
    if (rawRisk === "") {
      return { ok: false, error: "單筆風險百分比不可空白（需介於 0.2% ～ 5.0%）。" };
    }
    const r = Number(rawRisk);
    if (!Number.isFinite(r) || r <= 0) {
      return { ok: false, error: `單筆風險比例無效（輸入：${rawRisk}），禁止以 0 或負數送出。` };
    }
    if (r < RISK_PCT_MIN - 1e-9 || r > RISK_PCT_MAX + 1e-9) {
      return {
        ok: false,
        error: `單筆風險比例超出允許範圍（需介於 ${(RISK_PCT_MIN * 100).toFixed(1)}% ～ ${(RISK_PCT_MAX * 100).toFixed(1)}%）。`,
      };
    }
    resolvedRiskPct = r;
  }

  return { ok: true, capitalNtd, riskPct: resolvedRiskPct };
}

/**
 * Derive explicit trade contract & execution specification so quote source,
 * executable contract, multiplier, risk cap, and current action contracts can NEVER be conflated.
 */
function buildExecutionSpec({
  def,
  quoteSourceCode,
  activeCount,
  totalHorizons,
  verdict,
  riskPlan,
  listedMiniDef = null,
}) {
  const isActionableLong = activeCount > 0 && verdict !== "FULL_EXIT";

  if (def.cid === "TX") {
    const m = /^TXF([A-L]\d-F)$/.exec(String(quoteSourceCode || ""));
    const tradeCode = m ? `TMF${m[1]}` : "TMF（微型台指近月）";
    const capContracts = riskPlan?.riskLocked ? 0 : (riskPlan?.maxContracts ?? 0);
    return {
      quoteSourceCode: quoteSourceCode || "TX",
      quoteSourceLabel: `大台指報價 (${quoteSourceCode || "TX"})`,
      tradeContractCode: tradeCode,
      tradeContractName: "微型臺指期貨 (TMF)",
      multiplierLabel: "NT$10 / 點",
      verified: true,
      canGenerateOrderText: true,
      blockOrderReason: null,
      riskCapContracts: capContracts,
      actionContracts: isActionableLong ? capContracts : 0,
      isUsingMiniAlternative: false,
      unitText: "口微台 (TMF)",
    };
  }

  if (!riskPlan?.verified || !riskPlan?.shares) {
    return {
      quoteSourceCode: quoteSourceCode || def.cid,
      quoteSourceLabel: `${def.name} (${quoteSourceCode || def.cid})`,
      tradeContractCode: null,
      tradeContractName: null,
      multiplierLabel: "契約乘數未驗證（可能為除權息調整契約）",
      verified: false,
      canGenerateOrderText: false,
      blockOrderReason: "契約乘數未驗證，禁止產生下單文字",
      riskCapContracts: 0,
      actionContracts: 0,
      isUsingMiniAlternative: false,
      unitText: "口",
    };
  }

  if (!riskPlan.riskLocked) {
    const shares = riskPlan.shares;
    const isMini = shares === 100;
    return {
      quoteSourceCode: quoteSourceCode || def.cid,
      quoteSourceLabel: `${def.name} (${quoteSourceCode || def.cid})`,
      tradeContractCode: quoteSourceCode || def.cid,
      tradeContractName: `${def.name} (${def.cid})`,
      multiplierLabel: `${shares.toLocaleString()} 股 / 口`,
      verified: true,
      canGenerateOrderText: true,
      blockOrderReason: null,
      riskCapContracts: riskPlan.maxContracts,
      actionContracts: isActionableLong ? riskPlan.maxContracts : 0,
      isUsingMiniAlternative: false,
      unitText: isMini ? `口小型 (${def.cid})` : `口 (${def.cid})`,
    };
  }

  // Standard contract locked due to risk budget -> only switch to mini if an ACTUAL TAIFEX-listed mini exists
  if (listedMiniDef && riskPlan.miniEstimate && riskPlan.miniEstimate.maxContracts > 0) {
    const capContracts = riskPlan.miniEstimate.maxContracts;
    return {
      quoteSourceCode: quoteSourceCode || def.cid,
      quoteSourceLabel: `${def.name} (${quoteSourceCode || def.cid})`,
      tradeContractCode: listedMiniDef.contractCode || listedMiniDef.cid,
      tradeContractName: `${listedMiniDef.name} (${listedMiniDef.cid})`,
      multiplierLabel: "100 股 / 口（期交所掛牌小型股期）",
      verified: true,
      canGenerateOrderText: true,
      blockOrderReason: null,
      riskCapContracts: capContracts,
      actionContracts: isActionableLong ? capContracts : 0,
      isUsingMiniAlternative: true,
      unitText: `口小型 (${listedMiniDef.cid})`,
    };
  }

  return {
    quoteSourceCode: quoteSourceCode || def.cid,
    quoteSourceLabel: `${def.name} (${quoteSourceCode || def.cid})`,
    tradeContractCode: quoteSourceCode || def.cid,
    tradeContractName: `${def.name} (${def.cid})`,
    multiplierLabel: `${riskPlan.shares.toLocaleString()} 股 / 口`,
    verified: true,
    canGenerateOrderText: true,
    blockOrderReason: null,
    riskCapContracts: 0,
    actionContracts: 0,
    isUsingMiniAlternative: false,
    unitText: `口 (${def.cid})`,
  };
}

/**
 * Analyze a single SSF (or TX) with Multi-Horizon BB Hysteresis (20/50/100, ±1σ) & Single BB(20, ±1σ).
 */
export function analyzeBBHysteresis(def, bars, liveQ, spotQ, opts = {}, rolloverCount = 0) {
  const strategy = opts.strategy === "bb20_lo" ? "bb20_lo" : "bb_multi_lo";
  const horizons = strategy === "bb20_lo" ? [20] : BB_HORIZONS;
  const riskCheck = validateRiskParams({
    capital: opts.capitalNtd,
    riskPct: opts.riskPct,
  });
  if (!riskCheck.ok) {
    throw new RangeError(riskCheck.error);
  }
  const { capitalNtd, riskPct } = riskCheck;
  const listedMiniDef = opts.listedMiniDef ?? null;

  const n = bars.length;
  const closes = bars.map((b) => b.close);
  const volumes = bars.map((b) => b.volume);

  const hResults = {};
  for (const L of BB_HORIZONS) {
    hResults[L] = computeHorizonHysteresis(closes, L, BB_K);
  }

  const lastIdx = n - 1;
  const prevIdx = Math.max(0, n - 2);
  const lastBar = bars[lastIdx];
  const prevBar = bars[prevIdx];
  const lastPrice = lastBar.close;

  // 20-day average volume
  const volStart = Math.max(0, n - 20);
  let volSum = 0;
  for (let i = volStart; i < n; i++) volSum += volumes[i];
  const avgVol20 = Math.round(volSum / Math.max(1, n - volStart));

  // Evaluate active strategy horizons
  const horizonCards = horizons.map((L) => {
    const hr = hResults[L];
    const ready = Number.isFinite(hr.ma[lastIdx]);
    const st = ready ? hr.state[lastIdx] : 0;
    const prevSt = ready && prevIdx < lastIdx ? hr.state[prevIdx] : st;
    const flip = ready ? hr.flips[lastIdx] : null;
    const maVal = round2(hr.ma[lastIdx]);
    const upVal = round2(hr.up[lastIdx]);
    const dnVal = round2(hr.dn[lastIdx]);
    const distToUpPct = upVal > 0 ? round2(((upVal - lastPrice) / lastPrice) * 100) : null;
    const distToDnPct = dnVal > 0 ? round2(((lastPrice - dnVal) / lastPrice) * 100) : null;
    return {
      win: L,
      ready,
      state: st, // 1 = LONG, 0 = FLAT
      prevState: prevSt,
      flip, // "BUY" | "EXIT" | null
      ma: maVal,
      upper: upVal,
      lower: dnVal,
      distToUpPct,
      distToDnPct,
    };
  });

  const activeCount = horizonCards.filter((h) => h.state === 1).length;
  const totalHorizons = horizons.length;
  const prevActiveCount = horizonCards.filter((h) => h.prevState === 1).length;
  const newBuys = horizonCards.filter((h) => h.flip === "BUY").map((h) => h.win);
  const newExits = horizonCards.filter((h) => h.flip === "EXIT").map((h) => h.win);

  const heldCards = horizonCards.filter((h) => h.state === 1 && h.lower != null);
  const flatCards = horizonCards.filter((h) => h.state === 0 && h.upper != null);
  const nearestExitBand = heldCards.length > 0 ? Math.max(...heldCards.map((h) => h.lower)) : null;
  const nearestEntryBand = flatCards.length > 0 ? Math.min(...flatCards.map((h) => h.upper)) : null;
  const exitBufferPct =
    nearestExitBand != null && lastPrice > 0
      ? round2(((lastPrice - nearestExitBand) / lastPrice) * 100)
      : null;
  const entryGapPct =
    nearestEntryBand != null && lastPrice > 0
      ? round2(((nearestEntryBand - lastPrice) / lastPrice) * 100)
      : null;

  let verdict = "FLAT";
  let actionLabel = "空手觀望";
  let priority = 4;

  if (newBuys.length > 0) {
    verdict = prevActiveCount === 0 ? "NEW_BUY" : "ADD_BUY";
    actionLabel =
      prevActiveCount === 0
        ? `明日開盤進多（突破 ${newBuys.map((w) => `${w}日`).join("/")} +1σ）`
        : `明日開盤加碼至 ${activeCount}/${totalHorizons}（${newBuys.map((w) => `${w}日`).join("/")} 翻多）`;
    priority = 0;
  } else if (newExits.length > 0) {
    verdict = activeCount === 0 ? "FULL_EXIT" : "TRIM_EXIT";
    actionLabel =
      activeCount === 0
        ? `明日開盤全部清倉（跌破 ${newExits.map((w) => `${w}日`).join("/")} -1σ）`
        : `明日開盤減碼至 ${activeCount}/${totalHorizons}（${newExits.map((w) => `${w}日`).join("/")} 轉空手）`;
    priority = 0;
  } else if (activeCount > 0) {
    verdict = "HOLD_LONG";
    actionLabel = `多頭續抱 ${activeCount}/${totalHorizons}（退場防線 ${nearestExitBand ?? "—"}）`;
    priority = 2;
  } else if (entryGapPct != null && entryGapPct <= 2.2) {
    verdict = "WATCH_NEAR_BUY";
    actionLabel = `蓄勢觀察（距 +1σ 僅差 ${entryGapPct}%）`;
    priority = 1;
  }

  const refPrice = parseNum(liveQ?.CRefPrice) || prevBar.close;
  const diff = round2(lastPrice - refPrice) ?? 0;
  const diffRate = refPrice > 0 ? round2((diff / refPrice) * 100) ?? 0 : 0;
  const spotPrice = parseNum(spotQ?.CLastPrice);
  const bid1 = parseNum(liveQ?.CBidPrice1);
  const ask1 = parseNum(liveQ?.CAskPrice1);
  const spreadPct =
    bid1 > 0 && ask1 > 0 && ask1 >= bid1 && lastPrice > 0
      ? round2(((ask1 - bid1) / lastPrice) * 100)
      : null;
  const liquidityWarn = def.cid !== "TX" && (avgVol20 < 200 || (spreadPct !== null && spreadPct > 0.5));

  const refExitPx = nearestExitBand ?? hResults[20].dn[lastIdx] ?? lastPrice * 0.94;
  const stopDist = Math.max(0.05, Math.abs(lastPrice - refExitPx));
  const stopPct = round2((stopDist / lastPrice) * 100);

  let riskPlan;
  if (def.cid === "TX") {
    const budget = Math.round(capitalNtd * riskPct);
    const tmfRisk = Math.round(stopDist * 10 + 100);
    const maxContracts = tmfRisk > 0 ? Math.floor(budget / tmfRisk) : 0;
    riskPlan = {
      verified: true,
      shares: 10,
      unitLabel: "口微台(TMF)",
      capitalNtd: Math.round(capitalNtd),
      riskPct,
      riskBudgetNtd: budget,
      riskPerContractNtd: tmfRisk,
      maxContracts,
      riskLocked: maxContracts <= 0,
      lockReason: maxContracts <= 0 ? `單口微台結構風險 NT$${tmfRisk.toLocaleString()} 超過預算 NT$${budget.toLocaleString()}` : null,
    };
  } else {
    const spec = inferSSFContractSpec({
      cid: def.cid,
      name: def.name,
      kindId: def.kindId,
      coreSpec: CORE_BY_CID.get(def.cid) || null,
    });
    const verified = def.officialRegistryVerified ?? spec.officialRegistryVerified;
    const shares = verified ? (def.defaultShares ?? spec.shares) : null;
    riskPlan = computeSSFRiskPlan({
      entryPrice: lastPrice,
      stopDist,
      shares,
      spreadPct,
      officialRegistryVerified: verified,
      registryVerified: verified,
      capitalNtd,
      riskPct,
    });
    // Only offer mini 100-share alternative when an actual TAIFEX-listed mini contract exists for this underlying!
    if (shares === 2000 && riskPlan.riskLocked && listedMiniDef) {
      const miniPlan = computeSSFRiskPlan({
        entryPrice: lastPrice,
        stopDist,
        shares: 100,
        spreadPct,
        officialRegistryVerified: true,
        registryVerified: true,
        capitalNtd,
        riskPct,
      });
      riskPlan.miniEstimate = {
        cid: listedMiniDef.cid,
        name: listedMiniDef.name,
        contractCode: listedMiniDef.contractCode || listedMiniDef.cid,
        shares: 100,
        riskPerContractNtd: miniPlan.riskPerContractNtd,
        maxContracts: miniPlan.maxContracts,
      };
    }
  }

  const quoteSourceCode = liveQ?.SymbolID ?? def.cid;
  const executionSpec = buildExecutionSpec({
    def,
    quoteSourceCode,
    activeCount,
    totalHorizons,
    verdict,
    riskPlan,
    listedMiniDef,
  });

  const recentFlips = [];
  const lookStart = Math.max(20, n - 20);
  for (let i = lookStart; i < n; i++) {
    for (const L of horizons) {
      const fl = hResults[L].flips[i];
      if (fl) {
        recentFlips.push({
          date: bars[i].date,
          cid: def.cid,
          stockId: def.stockId,
          name: def.name,
          win: L,
          type: fl,
          price: round2(bars[i].close),
          band: round2(fl === "BUY" ? hResults[L].up[i] : hResults[L].dn[i]),
        });
      }
    }
  }

  const chartStart = Math.max(0, n - 85);
  const chartBars = [];
  for (let i = chartStart; i < n; i++) {
    const b = bars[i];
    chartBars.push({
      d: b.date,
      o: round2(b.open),
      h: round2(b.high),
      l: round2(b.low),
      c: round2(b.close),
      v: Math.round(b.volume),
      m20: round2(hResults[20].ma[i]),
      u20: round2(hResults[20].up[i]),
      l20: round2(hResults[20].dn[i]),
      s20: hResults[20].state[i],
      f20: hResults[20].flips[i],
      m50: round2(hResults[50].ma[i]),
      u50: round2(hResults[50].up[i]),
      l50: round2(hResults[50].dn[i]),
      s50: hResults[50].state[i],
      f50: hResults[50].flips[i],
      s100: hResults[100].state[i],
    });
  }

  return {
    cid: def.cid,
    contractCode: quoteSourceCode,
    stockId: def.stockId,
    name: def.name,
    sector: def.sector,
    defaultShares: def.defaultShares ?? null,
    miniHint: def.miniHint ?? null,
    isCustom: Boolean(def.isCustom),
    dynamicRank: def.isDynamicRank ?? null,
    lastDate: lastBar.date,
    isLiveToday: Boolean(lastBar.isLiveToday),
    lastPrice: round2(lastPrice),
    diff,
    diffRate,
    spotPrice: Number.isFinite(spotPrice) ? round2(spotPrice) : null,
    basis: Number.isFinite(spotPrice) ? round2(lastPrice - spotPrice) : null,
    volume: Math.round(lastBar.volume),
    avgVol20,
    spreadPct,
    liquidityWarn,
    openInterest: parseNum(liveQ?.OpenInterest) || null,
    rolloverCount,
    warmupBars: n,
    strategy,
    verdict,
    actionLabel,
    priority,
    activeCount,
    totalHorizons,
    allocationPct: Math.round((activeCount / totalHorizons) * 100),
    newBuys,
    newExits,
    horizons: horizonCards,
    nearestEntryBand,
    nearestExitBand,
    entryGapPct,
    exitBufferPct,
    stopDist: round2(stopDist),
    stopPct,
    riskPlan,
    executionSpec,
    sameUnderlyingGroup: null,
    recentFlips,
    chartBars,
  };
}

/**
 * Group scanned items sharing the same underlying stockId (e.g. CDF + QFF both map to 2330)
 * and annotate each affected item with sameUnderlyingGroup so risk budgets are aggregated.
 */
export function tagDuplicateUnderlyingGroups(items) {
  const byStockId = new Map();
  for (const it of items) {
    it.sameUnderlyingGroup = null;
    if (!it.stockId || it.stockId === "TAIEX") continue;
    const arr = byStockId.get(it.stockId) ?? [];
    arr.push(it);
    byStockId.set(it.stockId, arr);
  }
  const duplicateUnderlyingGroups = [];
  for (const [stockId, grp] of byStockId.entries()) {
    if (grp.length < 2) continue;
    const summary = {
      stockId,
      cids: grp.map((x) => x.cid),
      names: grp.map((x) => x.name),
      warning: `同標的 ${stockId} 同時列出 ${grp.map((x) => `${x.name}(${x.cid})`).join(" 與 ")}，請合併計算單一標的風險預算，切勿重複進場。`,
    };
    duplicateUnderlyingGroups.push(summary);
    for (const it of grp) {
      it.sameUnderlyingGroup = summary;
    }
  }
  return duplicateUnderlyingGroups;
}

/**
 * Run complete live BB Hysteresis scan across Core 15 (+TX), Dynamic Top 25, and Custom Tickers.
 */
export async function runBBScan(opts = {}) {
  const mode = opts.mode === "dynamic" ? "dynamic" : opts.mode === "custom_only" ? "custom_only" : "core";
  const strategy = opts.strategy === "bb20_lo" ? "bb20_lo" : "bb_multi_lo";
  const rawCustom = String(opts.rawCustom || "");

  const riskCheck = validateRiskParams({
    capital: opts.capitalNtd,
    riskPct: opts.riskPct,
  });
  if (!riskCheck.ok) {
    throw new RangeError(riskCheck.error);
  }
  const { capitalNtd, riskPct } = riskCheck;

  const clock = getTaipeiNow();
  const [liveMap, bulkHist] = await Promise.all([
    fetchTaifexLiveQuoteMap(),
    fetchTaifexBulkHistory(clock, 7),
  ]);

  const { spotByCid, frontByCid, cidsByStockId, directory } = liveMap;

  // Map stockId -> actually listed TAIFEX mini contract (100 shares, kindId === "8" or 小型)
  const miniByStockId = new Map();
  for (const d of directory) {
    if (!d.stockId) continue;
    if (d.defaultShares === 100 && d.officialRegistryVerified) {
      const prev = miniByStockId.get(d.stockId);
      if (!prev || d.vol > prev.vol) {
        miniByStockId.set(d.stockId, {
          cid: d.cid,
          name: d.name,
          vol: d.vol,
          contractCode: frontByCid.get(d.cid)?.SymbolID ?? d.cid,
        });
      }
    }
  }

  const targetMap = new Map();
  const unresolvedCustom = [];

  if (mode === "core") {
    for (const c of CORE_UNIVERSE) {
      targetMap.set(c.cid, { ...c, officialRegistryVerified: true, registryVerified: true });
    }
  } else if (mode === "dynamic") {
    targetMap.set("TX", { ...CORE_BY_CID.get("TX"), officialRegistryVerified: true, registryVerified: true });
    let rank = 0;
    for (const d of directory) {
      if (d.vol <= 0 && targetMap.size >= 16) break;
      if (targetMap.size >= 26) break;
      rank += 1;
      const core = CORE_BY_CID.get(d.cid);
      targetMap.set(d.cid, {
        cid: d.cid,
        stockId: d.stockId || core?.stockId || "",
        name: core?.name || d.name,
        sector: core?.sector || (d.kindId === "5" ? "ETF 期貨" : d.kindId === "8" ? "小型股期" : "熱門股期"),
        kindId: d.kindId,
        defaultShares: d.defaultShares,
        officialRegistryVerified: d.officialRegistryVerified,
        registryVerified: d.registryVerified,
        miniHint: core?.miniHint,
        isDynamicRank: rank,
      });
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
  ).slice(0, 12);

  const resolvedCustomCids = [];
  for (const rawTok of customTokens) {
    const tok = rawTok.toUpperCase();
    let matchedCid = null;
    if (tok === "TX" || tok === "TXF" || tok === "TMF" || tok === "MTX") {
      matchedCid = "TX";
    } else if (frontByCid.has(tok) || bulkHist.has(tok)) {
      matchedCid = tok;
    } else if (cidsByStockId.has(tok)) {
      matchedCid = cidsByStockId.get(tok)[0];
    } else if (tok.length === 2 && (frontByCid.has(`${tok}F`) || bulkHist.has(`${tok}F`))) {
      matchedCid = `${tok}F`;
    } else {
      const qNorm = normZh(rawTok);
      if (qNorm.length >= 2) {
        let exact = null;
        let prefix = null;
        let substr = null;
        for (const d of directory) {
          const core = CORE_BY_CID.get(d.cid);
          const cands = [normZh(d.name), core ? normZh(core.name) : ""].filter(Boolean);
          for (const cn of cands) {
            if (!exact && cn === qNorm) exact = d.cid;
            else if (!prefix && cn.startsWith(qNorm)) prefix = d.cid;
            else if (!substr && cn.includes(qNorm)) substr = d.cid;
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
        sector: core?.sector || "自選股期",
        kindId,
        defaultShares: spec.shares,
        officialRegistryVerified: spec.officialRegistryVerified,
        registryVerified: spec.registryVerified,
        miniHint: core?.miniHint,
        isCustom: true,
      });
    }
  }

  const items = [];
  const errors = [];
  for (const def of targetMap.values()) {
    const cmap = bulkHist.get(def.cid);
    const { bars, rolloverCount } = buildPanamaContinuous(cmap);
    if (bars.length < 25) {
      errors.push(`${def.name}(${def.cid}): 歷史日K不足 (${bars.length}日)`);
      continue;
    }
    const liveQ = frontByCid.get(def.cid);
    const spotQ = spotByCid.get(def.cid);
    const merged = mergeLiveTodayBar(bars, liveQ);
    const listedMiniDef = def.stockId && def.defaultShares === 2000 ? (miniByStockId.get(def.stockId) ?? null) : null;
    items.push(
      analyzeBBHysteresis(
        def,
        merged,
        liveQ,
        spotQ,
        { strategy, capitalNtd, riskPct, listedMiniDef },
        rolloverCount
      )
    );
  }

  // Detect duplicate underlying stocks (e.g. CDF + QFF both map to 2330) so risk is aggregated
  const duplicateUnderlyingGroups = tagDuplicateUnderlyingGroups(items);

  items.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (b.activeCount !== a.activeCount) return b.activeCount - a.activeCount;
    if (a.isCustom !== b.isCustom) return a.isCustom ? -1 : 1;
    return (b.volume || 0) - (a.volume || 0);
  });

  const allRecentFlips = items
    .flatMap((it) => it.recentFlips)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 35);

  const counts = {
    total: items.length,
    totalListedTaifex: directory.length,
    newBuy: items.filter((i) => i.verdict === "NEW_BUY" || i.verdict === "ADD_BUY").length,
    newExit: items.filter((i) => i.verdict === "FULL_EXIT" || i.verdict === "TRIM_EXIT").length,
    holdLong: items.filter((i) => i.verdict === "HOLD_LONG").length,
    watchNearBuy: items.filter((i) => i.verdict === "WATCH_NEAR_BUY").length,
    flat: items.filter((i) => i.verdict === "FLAT").length,
  };

  return {
    ok: true,
    scannedAt: clock.iso,
    clock,
    mode,
    strategy,
    strategyMeta:
      strategy === "bb20_lo"
        ? {
            id: "bb20_lo",
            name: "BB(20, ±1σ) 單口純多遲滯通道",
            rule: "收盤 > MA20+1σ → 次日開盤進多；收盤 < MA20-1σ → 次日開盤平倉",
            benchmark10Y: "研究揭露（15檔核心權值，含選股倖存者偏差）：10年年化 24.2% · Sh 1.72 · MDD -12.1%",
            benchmark3YTaifex: "3年期交所合約年化 27.7% · Sh 1.52（歷史參考，非未來保證）",
          }
        : {
            id: "bb_multi_lo",
            name: "BB(20/50/100, ±1σ) 多週期純多遲滯通道",
            rule: "三條通道各自收盤 > +1σ 進多、< -1σ 空手，中間緩衝區不洗盤",
            benchmark10Y: "研究揭露（15檔核心權值，含選股倖存者偏差）：10年年化 25.3% · Sh 1.69 · MDD -15.5%",
            benchmark3YTaifex: "3年期交所合約年化 27.7% · Sh 1.41（歷史參考，非未來保證）",
          },
    riskConfig: {
      capitalNtd,
      riskPct,
      riskBudgetNtd: Math.round(capitalNtd * riskPct),
    },
    counts,
    resolvedCustomCids,
    unresolvedCustom,
    duplicateUnderlyingGroups,
    items,
    recentFlips: allRecentFlips,
    catalog: directory.slice(0, 120).map((d) => ({
      cid: d.cid,
      stockId: d.stockId,
      name: d.name,
      vol: d.vol,
      kindId: d.kindId,
    })),
    errors,
  };
}
