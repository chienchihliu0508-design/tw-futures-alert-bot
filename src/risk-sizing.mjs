// Pure ESM risk sizing & contract-registry verification helpers (Cloudflare Workers safe — zero node:* imports)

export const DEFAULT_CAPITAL_NTD = 1_400_000
export const DEFAULT_RISK_PCT = 0.005 // 0.5% => NT$7,000 per trade on NT$1.4M

export function getTwTickSize(price) {
  const p = Number(price)
  if (!Number.isFinite(p) || p <= 0) return 0.05
  if (p < 10) return 0.01
  if (p < 50) return 0.05
  if (p < 100) return 0.1
  if (p < 500) return 0.5
  if (p < 1000) return 1
  return 5
}

export function inferSSFContractSpec({ cid = "", name = "", kindId = "", coreSpec = null } = {}) {
  const code = String(cid || "").trim().toUpperCase()
  const cname = String(name || "")
  const kind = String(kindId || "")

  // Corporate-action adjusted contracts (e.g. OP1, CM1, PS1, PS2) end with a digit and may have non-standard multipliers
  if (/\d$/.test(code)) {
    return {
      shares: null,
      officialRegistryVerified: false,
      registryVerified: false,
      contractType: "adjusted_unverified",
    }
  }

  if (kind === "8") {
    return {
      shares: 100,
      officialRegistryVerified: true,
      registryVerified: true,
      contractType: "mini_ssf",
    }
  }

  if (kind === "5") {
    return {
      shares: coreSpec?.defaultShares ?? 10000,
      officialRegistryVerified: true,
      registryVerified: true,
      contractType: "etf_futures",
    }
  }

  if (kind === "4") {
    const isMiniName = cname.includes("小型")
    return {
      shares: coreSpec?.defaultShares ?? (isMiniName ? 100 : 2000),
      officialRegistryVerified: true,
      registryVerified: true,
      contractType: isMiniName ? "mini_ssf" : "standard_ssf",
    }
  }

  if (coreSpec?.defaultShares) {
    return {
      shares: coreSpec.defaultShares,
      officialRegistryVerified: true,
      registryVerified: true,
      contractType: coreSpec.kindId === "5" ? "etf_futures" : "standard_ssf",
    }
  }

  return {
    shares: null,
    officialRegistryVerified: false,
    registryVerified: false,
    contractType: "adjusted_unverified",
  }
}

export function computeSSFRiskPlan({
  entryPrice,
  stopDist,
  shares,
  spreadPct = null,
  officialRegistryVerified,
  registryVerified,
  capitalNtd = DEFAULT_CAPITAL_NTD,
  riskPct = DEFAULT_RISK_PCT,
  feePerSideNtd = 20,
  taxRatePerSide = 0.00002,
  minSlipTicks = 1,
} = {}) {
  const verified = Boolean(officialRegistryVerified ?? registryVerified)
  const cap = Number.isFinite(Number(capitalNtd)) && Number(capitalNtd) > 0 ? Number(capitalNtd) : DEFAULT_CAPITAL_NTD
  const rp = Number.isFinite(Number(riskPct)) && Number(riskPct) > 0 ? Number(riskPct) : DEFAULT_RISK_PCT
  const riskBudgetNtd = Math.round(cap * rp)

  const px = Number(entryPrice)
  const sd = Number(stopDist)
  const sh = Number(shares)

  if (!verified || !Number.isFinite(sh) || sh <= 0) {
    return {
      verified: false,
      shares: Number.isFinite(sh) && sh > 0 ? sh : null,
      capitalNtd: Math.round(cap),
      riskPct: rp,
      riskBudgetNtd,
      rawStopRiskNtd: null,
      roundtripFeeNtd: feePerSideNtd * 2,
      roundtripTaxNtd: null,
      estSlippageNtd: null,
      totalFrictionNtd: null,
      riskPerContractNtd: null,
      maxContracts: 0,
      riskLocked: true,
      lockReason: "契約乘數未驗證（可能為除權息調整契約），鎖定 0 口",
    }
  }

  const safePx = Number.isFinite(px) && px > 0 ? px : 0
  const safeSd = Number.isFinite(sd) && sd > 0 ? sd : 0
  const tickSize = getTwTickSize(safePx)

  const rawStopRiskNtd = Math.round(safeSd * sh)
  const roundtripFeeNtd = Math.round(feePerSideNtd * 2)
  const roundtripTaxNtd = Math.round(safePx * sh * taxRatePerSide * 2)

  const hasSpread = spreadPct != null && Number.isFinite(Number(spreadPct)) && Number(spreadPct) > 0
  const slipPerShare = hasSpread
    ? Math.max((safePx * Number(spreadPct)) / 100, tickSize * minSlipTicks)
    : tickSize * 2
  const estSlippageNtd = Math.round(slipPerShare * sh)
  const totalFrictionNtd = roundtripFeeNtd + roundtripTaxNtd + estSlippageNtd
  const riskPerContractNtd = Math.round(rawStopRiskNtd + totalFrictionNtd)

  const maxContracts = riskPerContractNtd > 0 ? Math.floor(riskBudgetNtd / riskPerContractNtd) : 0
  const riskLocked = maxContracts <= 0
  const lockReason = riskLocked
    ? `單口含費稅滑價風險 NT$${riskPerContractNtd.toLocaleString()} 超過單筆預算 NT$${riskBudgetNtd.toLocaleString()}，鎖定 0 口`
    : null

  return {
    verified: true,
    shares: sh,
    tickSize,
    capitalNtd: Math.round(cap),
    riskPct: rp,
    riskBudgetNtd,
    rawStopRiskNtd,
    roundtripFeeNtd,
    roundtripTaxNtd,
    estSlippageNtd,
    totalFrictionNtd,
    riskPerContractNtd,
    maxContracts,
    riskLocked,
    lockReason,
  }
}

export function computeMXFRiskPlan({
  entryPrice,
  stopDist,
  pointValue,
  capitalNtd = DEFAULT_CAPITAL_NTD,
  riskPct = DEFAULT_RISK_PCT,
  feePerSideNtd,
  taxRatePerSide = 0.00002,
  slippagePts = 2,
} = {}) {
  const pv = Number(pointValue)
  const feeSide =
    feePerSideNtd != null && Number.isFinite(Number(feePerSideNtd))
      ? Number(feePerSideNtd)
      : pv <= 10
        ? 15
        : pv <= 50
          ? 25
          : 50

  const cap = Number.isFinite(Number(capitalNtd)) && Number(capitalNtd) > 0 ? Number(capitalNtd) : DEFAULT_CAPITAL_NTD
  const rp = Number.isFinite(Number(riskPct)) && Number(riskPct) > 0 ? Number(riskPct) : DEFAULT_RISK_PCT
  const riskBudgetNtd = Math.round(cap * rp)

  const safePx = Number.isFinite(Number(entryPrice)) && Number(entryPrice) > 0 ? Number(entryPrice) : 0
  const safeSd = Number.isFinite(Number(stopDist)) && Number(stopDist) > 0 ? Number(stopDist) : 0
  const safePv = Number.isFinite(pv) && pv > 0 ? pv : 0

  const rawStopRiskNtd = Math.round(safeSd * safePv)
  const roundtripFeeNtd = Math.round(feeSide * 2)
  const roundtripTaxNtd = Math.round(safePx * safePv * taxRatePerSide * 2)
  const estSlippageNtd = Math.round(Math.max(0, Number(slippagePts) || 0) * safePv)
  const totalFrictionNtd = roundtripFeeNtd + roundtripTaxNtd + estSlippageNtd
  const riskPerContractNtd = Math.round(rawStopRiskNtd + totalFrictionNtd)

  const maxContracts = safePv > 0 && riskPerContractNtd > 0 ? Math.floor(riskBudgetNtd / riskPerContractNtd) : 0
  const riskLocked = maxContracts <= 0
  const lockReason = riskLocked
    ? `單口含費稅滑價風險 NT$${riskPerContractNtd.toLocaleString()} 超過單筆預算 NT$${riskBudgetNtd.toLocaleString()}，鎖定 0 口`
    : null

  return {
    pointValue: safePv,
    capitalNtd: Math.round(cap),
    riskPct: rp,
    riskBudgetNtd,
    rawStopRiskNtd,
    roundtripFeeNtd,
    roundtripTaxNtd,
    estSlippageNtd,
    totalFrictionNtd,
    riskPerContractNtd,
    maxContracts,
    riskLocked,
    lockReason,
  }
}

function isFiniteNumInput(v) {
  if (typeof v === "number") return Number.isFinite(v)
  if (typeof v === "string") {
    const s = v.trim()
    if (s === "") return false
    return Number.isFinite(Number(s))
  }
  return false
}

export function computeDivergenceRiskPlan(opts = {}) {
  const safeOpts = opts && typeof opts === "object" ? opts : {}
  const {
    entryPrice,
    stopDist,
    pointValue = 10,
    capitalNtd = DEFAULT_CAPITAL_NTD,
    riskPct = 0.0075,
    maxNotionalPct = 0.4,
    marginRate = 0.07,
    maxMarginPct = 0.35,
    rtPts = null,
    maxContractsCap = 5,
    staticMarginPerContractNtd = null,
    usedAccountMarginNtd = 0,
    maxAccountMarginPct = 0.35,
    riskStateInvalid = false,
  } = safeOpts

  const hasPrecommitted = Object.prototype.hasOwnProperty.call(safeOpts, "precommittedContracts")
  const precommittedContracts = safeOpts.precommittedContracts

  const hasUsedMgn =
    Object.prototype.hasOwnProperty.call(safeOpts, "usedAccountMarginNtd") &&
    safeOpts.usedAccountMarginNtd !== undefined

  const invalidInput =
    Boolean(riskStateInvalid) ||
    !isFiniteNumInput(pointValue) || Number(pointValue) <= 0 ||
    !isFiniteNumInput(capitalNtd) || Number(capitalNtd) <= 0 ||
    !isFiniteNumInput(riskPct) || Number(riskPct) <= 0 ||
    !isFiniteNumInput(maxNotionalPct) || Number(maxNotionalPct) <= 0 ||
    !isFiniteNumInput(marginRate) || Number(marginRate) <= 0 ||
    !isFiniteNumInput(maxMarginPct) || Number(maxMarginPct) <= 0 ||
    !isFiniteNumInput(maxAccountMarginPct) || Number(maxAccountMarginPct) <= 0 ||
    !isFiniteNumInput(entryPrice) || Number(entryPrice) <= 0 ||
    !isFiniteNumInput(stopDist) || Number(stopDist) <= 0 ||
    !isFiniteNumInput(maxContractsCap) || Number(maxContractsCap) <= 0 ||
    (rtPts !== null && rtPts !== undefined && (!isFiniteNumInput(rtPts) || Number(rtPts) < 0)) ||
    (hasUsedMgn && (!isFiniteNumInput(usedAccountMarginNtd) || Number(usedAccountMarginNtd) < 0)) ||
    (staticMarginPerContractNtd !== null && staticMarginPerContractNtd !== undefined && (!isFiniteNumInput(staticMarginPerContractNtd) || Number(staticMarginPerContractNtd) <= 0)) ||
    (hasPrecommitted && (!isFiniteNumInput(precommittedContracts) || Number(precommittedContracts) < 0))

  const safePv = isFiniteNumInput(pointValue) && Number(pointValue) > 0 ? Number(pointValue) : 10
  const cap = isFiniteNumInput(capitalNtd) && Number(capitalNtd) > 0 ? Number(capitalNtd) : DEFAULT_CAPITAL_NTD
  const rp = isFiniteNumInput(riskPct) && Number(riskPct) > 0 ? Number(riskPct) : 0.0075
  const notCapPct = isFiniteNumInput(maxNotionalPct) && Number(maxNotionalPct) > 0 ? Number(maxNotionalPct) : 0.4
  const mRate = isFiniteNumInput(marginRate) && Number(marginRate) > 0 ? Number(marginRate) : 0.07
  const mCapPct = isFiniteNumInput(maxMarginPct) && Number(maxMarginPct) > 0 ? Number(maxMarginPct) : 0.35
  const acctMCapPct = isFiniteNumInput(maxAccountMarginPct) && Number(maxAccountMarginPct) > 0 ? Number(maxAccountMarginPct) : mCapPct
  const usedMgn = isFiniteNumInput(usedAccountMarginNtd) && Number(usedAccountMarginNtd) > 0 ? Number(usedAccountMarginNtd) : 0
  const HARD_MAX_CONTRACTS_CAP = 5
  const reqCap = isFiniteNumInput(maxContractsCap) && Number(maxContractsCap) > 0 ? Math.floor(Number(maxContractsCap)) : 0
  const hardCap = Math.min(HARD_MAX_CONTRACTS_CAP, reqCap)

  const safePx = isFiniteNumInput(entryPrice) && Number(entryPrice) > 0 ? Number(entryPrice) : 0
  const safeSd = isFiniteNumInput(stopDist) && Number(stopDist) > 0 ? Number(stopDist) : 0
  // Align with tw-tide-research CONTRACT_SPECS["TX"] (TMF: 9.2 pts RT, MXF: 4.5 pts RT, TXF: 3.0 pts RT)
  const effRtPts =
    rtPts != null && isFiniteNumInput(rtPts) && Number(rtPts) >= 0
      ? Number(rtPts)
      : safePv <= 10
        ? 9.2
        : safePv <= 50
          ? 4.5
          : 3.0

  // Conservative fixed-precision integer arithmetic (matches Python v4/v5 identically!):
  // Budgets round DOWN (floor), risk/cost/notional/margin per contract round UP (ceil).
  const riskBudgetNtd = Math.floor(cap * rp + 1e-9)
  const rawStopRiskNtd = Math.ceil(safeSd * safePv - 1e-9)
  const totalFrictionNtd = Math.ceil(effRtPts * safePv - 1e-9)
  const riskPerContractNtd = Math.ceil((safeSd + effRtPts) * safePv - 1e-9)
  const notionalPerContractNtd = Math.ceil(safePx * safePv - 1e-9)
  const dynMarginPerContractNtd = Math.ceil(safePx * safePv * mRate - 1e-9)
  const marginPerContractNtd =
    staticMarginPerContractNtd != null && isFiniteNumInput(staticMarginPerContractNtd) && Number(staticMarginPerContractNtd) > 0
      ? Math.max(dynMarginPerContractNtd, Math.ceil(Number(staticMarginPerContractNtd)))
      : dynMarginPerContractNtd

  const contractsByRisk = riskPerContractNtd > 0 ? Math.floor(riskBudgetNtd / riskPerContractNtd) : 0
  const contractsByNotional = notionalPerContractNtd > 0 ? Math.floor(Math.floor(cap * notCapPct + 1e-9) / notionalPerContractNtd) : 0
  const maxSingleMarginNtd = Math.floor(cap * mCapPct + 1e-9)
  let contractsByMargin = marginPerContractNtd > 0 ? Math.floor(maxSingleMarginNtd / marginPerContractNtd) : 0
  // Strict < 35% boundary: hitting exact ceiling (used + new >= max) is disallowed!
  while (contractsByMargin > 0 && contractsByMargin * marginPerContractNtd >= maxSingleMarginNtd) {
    contractsByMargin -= 1
  }
  const maxAcctMarginNtd = Math.floor(cap * acctMCapPct + 1e-9)
  const usedCeil = Math.ceil(usedMgn)
  const remainingAccountMarginNtd = Math.max(0, maxAcctMarginNtd - usedCeil)
  let contractsByAccountMargin = marginPerContractNtd > 0 && usedCeil < maxAcctMarginNtd
    ? Math.floor(remainingAccountMarginNtd / marginPerContractNtd)
    : 0
  while (contractsByAccountMargin > 0 && usedCeil + contractsByAccountMargin * marginPerContractNtd >= maxAcctMarginNtd) {
    contractsByAccountMargin -= 1
  }

  let rawMax = invalidInput
    ? 0
    : Math.max(0, Math.min(contractsByRisk, contractsByNotional, contractsByMargin, contractsByAccountMargin, hardCap))
  // Execution-time gap defense: if precommittedContracts is supplied, ONLY allow reducing (never increasing!)
  if (!invalidInput && hasPrecommitted) {
    rawMax = Math.max(0, Math.min(rawMax, Math.floor(Number(precommittedContracts))))
  }
  const maxContracts = rawMax
  const riskLocked = maxContracts <= 0
  let capBinding = "risk"
  if (invalidInput) {
    capBinding = "invalid_input_fail_closed"
  } else if (riskLocked) {
    capBinding = "locked"
  } else if (maxContracts === hardCap && hardCap < Math.min(contractsByRisk, contractsByNotional, contractsByMargin)) {
    capBinding = "hard_cap_5"
  } else if (maxContracts === contractsByAccountMargin && contractsByAccountMargin < contractsByRisk) {
    capBinding = "account_margin_3sleeve"
  } else if (maxContracts === contractsByNotional && contractsByNotional < contractsByRisk) {
    capBinding = "notional"
  } else if (maxContracts === contractsByMargin && contractsByMargin < contractsByRisk) {
    capBinding = "margin"
  }

  let lockReason = null
  if (riskLocked) {
    if (invalidInput) {
      lockReason = `風控輸入參數無效或缺失，Fail-Closed 鎖定 0 口`
    } else if (contractsByAccountMargin <= 0 && usedMgn > 0) {
      lockReason = `三倉合併保證金已用 NT$${Math.ceil(usedMgn).toLocaleString()}，剩餘額度 NT$${remainingAccountMarginNtd.toLocaleString()} 不足單口保證金 NT$${marginPerContractNtd.toLocaleString()}，鎖定 0 口`
    } else if (contractsByRisk <= 0) {
      lockReason = `單口含費稅滑價風險 NT$${riskPerContractNtd.toLocaleString()} 超過單筆預算 NT$${riskBudgetNtd.toLocaleString()}，鎖定 0 口`
    } else if (contractsByNotional <= 0) {
      lockReason = `單口名目 NT$${notionalPerContractNtd.toLocaleString()} 超過單引擎名目上限 ${Math.round(notCapPct * 100)}% (NT$${Math.floor(cap * notCapPct).toLocaleString()})，鎖定 0 口`
    } else {
      lockReason = `保證金上限鎖定 0 口`
    }
  }

  const estTotalMarginNtd = maxContracts * marginPerContractNtd
  const estTotalNotionalNtd = maxContracts * notionalPerContractNtd
  const estTotalRiskNtd = maxContracts * riskPerContractNtd

  return {
    pointValue: safePv,
    capitalNtd: Math.floor(cap),
    riskPct: rp,
    maxNotionalPct: notCapPct,
    marginRate: mRate,
    maxMarginPct: mCapPct,
    maxAccountMarginPct: acctMCapPct,
    usedAccountMarginNtd: Math.ceil(usedMgn),
    remainingAccountMarginNtd,
    maxContractsCap: hardCap,
    rtPts: effRtPts,
    riskBudgetNtd,
    rawStopRiskNtd,
    totalFrictionNtd,
    riskPerContractNtd,
    notionalPerContractNtd,
    marginPerContractNtd,
    contractsByRisk,
    contractsByNotional,
    contractsByMargin,
    contractsByAccountMargin,
    maxContracts,
    capBinding,
    estTotalMarginNtd,
    estTotalMarginPct: cap > 0 ? Number(((estTotalMarginNtd / cap) * 100).toFixed(2)) : 0,
    estTotalNotionalNtd,
    estTotalNotionalPct: cap > 0 ? Number(((estTotalNotionalNtd / cap) * 100).toFixed(1)) : 0,
    estTotalRiskNtd,
    riskLocked,
    lockReason,
  }
}

export function enrichSSFItemWithRisk(item, riskOpts = {}) {
  if (!item || typeof item !== "object") return item
  const inferred = inferSSFContractSpec({
    cid: item.cid,
    name: item.name,
    kindId: item.kindId ?? (item.defaultShares === 10000 ? "5" : item.defaultShares === 100 ? "8" : "4"),
  })

  // Normalize mismatched upstream flags (`officialRegistryVerified` vs `registryVerified`)
  let verified
  if (item.officialRegistryVerified !== undefined || item.registryVerified !== undefined) {
    if (item.officialRegistryVerified === false || item.registryVerified === false) {
      verified = false
    } else {
      verified = Boolean(item.officialRegistryVerified ?? item.registryVerified)
    }
    if (/\d$/.test(String(item.cid || "").trim().toUpperCase())) {
      verified = false
    }
  } else {
    verified = inferred.officialRegistryVerified
  }

  const shares = verified ? (Number(item.defaultShares) > 0 ? Number(item.defaultShares) : inferred.shares) : null
  const tp = item.tradePlan || {}
  const riskPlan = computeSSFRiskPlan({
    entryPrice: tp.entryPrice ?? item.lastPrice,
    stopDist: tp.stopDist,
    shares,
    spreadPct: item.spreadPct,
    officialRegistryVerified: verified,
    registryVerified: verified,
    ...riskOpts,
  })

  return {
    ...item,
    contractType: item.contractType || inferred.contractType,
    defaultShares: shares ?? item.defaultShares ?? null,
    officialRegistryVerified: verified,
    registryVerified: verified,
    riskPlan,
  }
}

export function isActionableSSFBreakout(
  item,
  { allowLocked = false, maxSpreadPct = 1.0, minAvgVol20 = 100 } = {}
) {
  if (!item) return false
  if (item.verdict !== "LONG_SIGNAL" && item.verdict !== "SHORT_SIGNAL") return false
  if (allowLocked) return true
  if (item.officialRegistryVerified === false || item.registryVerified === false) return false
  if (item.riskPlan?.riskLocked) return false
  if (item.spreadPct != null && Number.isFinite(Number(item.spreadPct)) && Number(item.spreadPct) > maxSpreadPct) {
    return false
  }
  if (item.avgVol20 != null && Number.isFinite(Number(item.avgVol20)) && Number(item.avgVol20) < minAvgVol20) {
    return false
  }
  return true
}
