/**
 * Pure frontend state, strict risk input validation, monotonic race guard,
 * persistent stale-data lock, and unambiguous execution-plan formatter.
 *
 * Shared directly between the browser app (app.js) and Node acceptance tests (tests/bb-scanner.test.mjs).
 */

export const CAPITAL_MIN_NTD = 100_000;
export const CAPITAL_MAX_NTD = 500_000_000;
export const RISK_PCT_PCT_MIN = 0.2;
export const RISK_PCT_PCT_MAX = 5.0;

export function fmtPrice(v) {
  if (v == null || !Number.isFinite(Number(v))) return "—";
  const n = Number(v);
  return n >= 1000
    ? n.toLocaleString("en-US", { maximumFractionDigits: 1 })
    : n.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

export function fmtPct(v, sign = true) {
  if (v == null || !Number.isFinite(Number(v))) return "—";
  const n = Number(v);
  return `${sign && n > 0 ? "+" : ""}${n.toFixed(2)}%`;
}

export function formatTaipeiTimestamp(iso) {
  if (!iso) return "—";
  return String(iso).replace("T", " ").replace("+08:00", " TPE");
}

/**
 * Strict frontend validation matching server-side validateRiskParams.
 * Rejects blank, 0, negative, NaN, Infinity, or out-of-range values with explicit reason.
 * Never silently substitutes default capital or riskPct.
 */
export function validateScanInputs({ capitalRaw, riskPctPctRaw } = {}) {
  const capStr = String(capitalRaw ?? "").trim();
  if (capStr === "") {
    return {
      ok: false,
      field: "capital",
      error: `帳戶本金不可空白（允許範圍：NT$${CAPITAL_MIN_NTD.toLocaleString()} ～ NT$${CAPITAL_MAX_NTD.toLocaleString()}）。`,
    };
  }
  const capitalNtd = Number(capStr);
  if (!Number.isFinite(capitalNtd) || capitalNtd <= 0) {
    return {
      ok: false,
      field: "capital",
      error: `帳戶本金無效（輸入：${capStr}），禁止輸入 0、負數或非數字。`,
    };
  }
  if (capitalNtd < CAPITAL_MIN_NTD || capitalNtd > CAPITAL_MAX_NTD) {
    return {
      ok: false,
      field: "capital",
      error: `帳戶本金超出範圍（輸入：NT$${capitalNtd.toLocaleString()}，需介於 NT$${CAPITAL_MIN_NTD.toLocaleString()} ～ NT$${CAPITAL_MAX_NTD.toLocaleString()}）。`,
    };
  }

  const riskStr = String(riskPctPctRaw ?? "").trim();
  if (riskStr === "") {
    return {
      ok: false,
      field: "riskPct",
      error: `單筆風險 % 不可空白（允許範圍：${RISK_PCT_PCT_MIN.toFixed(1)}% ～ ${RISK_PCT_PCT_MAX.toFixed(1)}%）。`,
    };
  }
  const riskPctPct = Number(riskStr);
  if (!Number.isFinite(riskPctPct) || riskPctPct <= 0) {
    return {
      ok: false,
      field: "riskPct",
      error: `單筆風險 % 無效（輸入：${riskStr}），禁止輸入 0、負數或非數字。`,
    };
  }
  if (riskPctPct < RISK_PCT_PCT_MIN - 1e-9 || riskPctPct > RISK_PCT_PCT_MAX + 1e-9) {
    return {
      ok: false,
      field: "riskPct",
      error: `單筆風險 % 超出範圍（輸入：${riskPctPct}%，需介於 ${RISK_PCT_PCT_MIN.toFixed(1)}% ～ ${RISK_PCT_PCT_MAX.toFixed(1)}%）。`,
    };
  }

  // Round decimal to 6 decimal places to eliminate binary float noise (e.g. 0.2 / 100 -> 0.002)
  const riskPctDecimal = Math.round(riskPctPct * 10000) / 1_000_000;
  return {
    ok: true,
    capitalNtd,
    riskPctPct,
    riskPctDecimal,
  };
}

export function filterScanItems(items, activeFilter = "ALL") {
  const list = Array.isArray(items) ? items : [];
  if (activeFilter === "BUY") return list.filter((i) => i.verdict === "NEW_BUY" || i.verdict === "ADD_BUY");
  if (activeFilter === "EXIT") return list.filter((i) => i.verdict === "FULL_EXIT" || i.verdict === "TRIM_EXIT");
  if (activeFilter === "HOLD") return list.filter((i) => i.verdict === "HOLD_LONG");
  if (activeFilter === "WATCH") return list.filter((i) => i.verdict === "WATCH_NEAR_BUY");
  return list;
}

/**
 * Determine whether Copy Execution Plan is allowed and why it may be blocked.
 */
export function getCopyPlanState(item, { isLoading = false, isStale = false, staleReason = null } = {}) {
  if (!item) {
    return { enabled: false, label: "複製執行筆記", reason: "尚未選取標的" };
  }
  if (isLoading) {
    return {
      enabled: false,
      label: "更新中（停用複製）",
      reason: "正在重新掃描最新風控與行情資料，完成前暫停複製以避免錯配舊口數。",
    };
  }
  if (isStale) {
    return {
      enabled: false,
      label: "資料已過期（停用複製）",
      reason: staleReason || "目前顯示為過期資料或輸入參數無效，請修正並重新掃描成功後再複製。",
    };
  }
  const es = item.executionSpec;
  if (es && es.canGenerateOrderText === false) {
    return {
      enabled: false,
      label: "未驗證契約（停用複製）",
      reason: es.blockOrderReason || "契約乘數未驗證（可能為除權息調整契約），禁止產生下單文字。",
    };
  }
  return { enabled: true, label: "複製執行筆記", reason: null };
}

/**
 * Resolve explicit execution specification with safe fallback.
 */
export function resolveExecutionSpec(item) {
  if (item?.executionSpec) return item.executionSpec;
  const rp = item?.riskPlan || {};
  const isTx = item?.cid === "TX";
  const isActionableLong = (item?.activeCount || 0) > 0 && item?.verdict !== "FULL_EXIT";
  if (isTx) {
    const cap = rp.riskLocked ? 0 : (rp.maxContracts ?? 0);
    return {
      quoteSourceCode: item.contractCode || "TX",
      quoteSourceLabel: `大台指報價 (${item.contractCode || "TX"})`,
      tradeContractCode: "TMF（微型台指近月）",
      tradeContractName: "微型臺指期貨 (TMF)",
      multiplierLabel: "NT$10 / 點",
      verified: true,
      canGenerateOrderText: true,
      blockOrderReason: null,
      riskCapContracts: cap,
      actionContracts: isActionableLong ? cap : 0,
      isUsingMiniAlternative: false,
      unitText: "口微台 (TMF)",
    };
  }
  const verified = Boolean(rp.verified && rp.shares);
  const cap = !verified || rp.riskLocked ? 0 : (rp.maxContracts ?? 0);
  return {
    quoteSourceCode: item?.contractCode || item?.cid || "—",
    quoteSourceLabel: `${item?.name || "—"} (${item?.contractCode || item?.cid || "—"})`,
    tradeContractCode: verified ? (item?.contractCode || item?.cid) : null,
    tradeContractName: verified ? `${item?.name || "—"} (${item?.cid || "—"})` : null,
    multiplierLabel: verified ? `${Number(rp.shares).toLocaleString()} 股 / 口` : "契約乘數未驗證",
    verified,
    canGenerateOrderText: verified,
    blockOrderReason: verified ? null : "契約乘數未驗證，禁止產生下單文字",
    riskCapContracts: cap,
    actionContracts: isActionableLong ? cap : 0,
    isUsingMiniAlternative: false,
    unitText: `口 (${item?.cid || "—"})`,
  };
}

/**
 * Build unambiguous execution note text separating quote source, trade contract,
 * contract multiplier, current action contracts (0 when flat/exit), and risk cap reference.
 * Returns null if canGenerateOrderText === false.
 */
export function buildOrderNote(item, riskConfig = null) {
  if (!item) return null;
  const es = resolveExecutionSpec(item);
  if (!es.canGenerateOrderText) return null;

  const rp = item.riskPlan || {};
  const capitalNtd = riskConfig?.capitalNtd ?? rp.capitalNtd ?? null;
  const riskPct = riskConfig?.riskPct ?? rp.riskPct ?? null;
  const budget = riskConfig?.riskBudgetNtd ?? rp.riskBudgetNtd ?? null;

  let sizingLine;
  if (item.verdict === "FULL_EXIT") {
    sizingLine = `本次動作口數：0 口（明日開盤既有部位全數平倉）`;
  } else if (es.actionContracts > 0) {
    sizingLine = `本次建議口數：${es.actionContracts} ${es.unitText}（風險上限參考：${es.riskCapContracts} ${es.unitText}）`;
  } else if ((item.activeCount || 0) === 0) {
    const capNote =
      es.riskCapContracts > 0
        ? `${es.riskCapContracts} ${es.unitText}`
        : "鎖定 0 口（單口風險超預算）";
    sizingLine = `本次建議口數：0 口（空手觀望，不開倉）｜若觸發進場風險上限參考：${capNote}`;
  } else {
    sizingLine = `本次建議口數：鎖定 0 口（單口風險超預算，不開倉）`;
  }

  const lines = [
    `【布林遲滯實戰計畫】${item.name} (${item.cid}${item.stockId ? `/${item.stockId}` : ""})`,
    `行情來源：${es.quoteSourceLabel}｜資料日：${item.lastDate}｜最新價：${fmtPrice(item.lastPrice)} (${fmtPct(item.diffRate)})`,
    `實際交易契約：${es.tradeContractName} [${es.tradeContractCode}]｜契約乘數：${es.multiplierLabel}`,
    `動作判讀：${item.actionLabel}｜目標倉位：${item.activeCount}/${item.totalHorizons}（${item.allocationPct}%）`,
    `進場線(+1σ)：${fmtPrice(item.nearestEntryBand)}｜退場防線(-1σ)：${fmtPrice(item.nearestExitBand)}`,
    sizingLine,
  ];

  if (capitalNtd != null && riskPct != null && budget != null) {
    lines.push(
      `風控基準：本金 NT$${Number(capitalNtd).toLocaleString()} × 風險 ${(Number(riskPct) * 100).toFixed(1)}% = 單筆預算 NT$${Number(budget).toLocaleString()}`
    );
  }
  if (item.sameUnderlyingGroup?.warning) {
    lines.push(`⚠️ 同標的重複曝險提醒：${item.sameUnderlyingGroup.warning}`);
  }
  return lines.join("\n");
}

/**
 * Stateful scan controller enforcing:
 * 1. Monotonic sequence guard + AbortController (prevents out-of-order responses & swapped success/failure races)
 * 2. Strict pre-flight input validation (blocks invalid fetch, never falls back to defaults)
 * 3. Persistent stale-data state across all filter switches until a newer scan succeeds
 */
export function createRadarController({
  fetcher = (...args) => fetch(...args),
  onStateChange = () => {},
  onValidPrefs = () => {},
} = {}) {
  const state = {
    appData: null,
    activeFilter: "ALL",
    activeCid: null,
    latestScanSeq: 0,
    isLoading: false,
    isStale: false,
    staleReason: null,
    lastSuccessAt: null,
    inputError: null,
    invalidField: null,
    warningMessage: null,
  };

  let inFlightController = null;

  function getSnapshot() {
    const items = state.appData?.items ?? [];
    const activeItem = state.activeCid ? items.find((x) => x.cid === state.activeCid) ?? null : null;
    const filteredItems = filterScanItems(items, state.activeFilter);
    const copyState = getCopyPlanState(activeItem, state);
    return {
      ...state,
      filteredItems,
      activeItem,
      copyState,
    };
  }

  function emit() {
    onStateChange(getSnapshot());
  }

  function setFilter(filter) {
    state.activeFilter = filter || "ALL";
    // Intentionally preserve isStale, staleReason, inputError, lastSuccessAt across ALL filter switches
    emit();
    return getSnapshot();
  }

  function setActiveCid(cid) {
    state.activeCid = cid || null;
    emit();
    return getSnapshot();
  }

  async function requestScan({ mode, strategy, custom, capitalRaw, riskPctPctRaw }) {
    state.latestScanSeq += 1;
    const seq = state.latestScanSeq;

    if (inFlightController) {
      try {
        inFlightController.abort();
      } catch {
        // ignore abort errors
      }
      inFlightController = null;
    }

    const validation = validateScanInputs({ capitalRaw, riskPctPctRaw });
    if (!validation.ok) {
      state.isLoading = false;
      state.inputError = validation.error;
      state.invalidField = validation.field;
      state.isStale = true;
      state.staleReason = `參數無效：${validation.error}`;
      state.warningMessage = null;
      emit();
      return { ok: false, blockedByValidation: true, error: validation.error, seq };
    }

    onValidPrefs({
      strategy,
      mode,
      custom: String(custom ?? "").trim(),
      capital: validation.capitalNtd,
      riskPct: validation.riskPctPct,
    });

    const controller = new AbortController();
    inFlightController = controller;
    state.isLoading = true;
    state.inputError = null;
    state.invalidField = null;
    state.warningMessage = null;
    emit();

    const params = new URLSearchParams({
      mode: mode || "core",
      strategy: strategy || "bb_multi_lo",
      custom: String(custom ?? "").trim(),
      capital: String(validation.capitalNtd),
      riskPct: String(validation.riskPctDecimal),
    });

    try {
      const res = await fetcher(`/api/scan-bb?${params.toString()}`, {
        cache: "no-store",
        signal: controller.signal,
      });

      if (seq !== state.latestScanSeq) {
        return { ok: false, staleIgnored: true, seq };
      }

      let json = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }

      if (seq !== state.latestScanSeq) {
        return { ok: false, staleIgnored: true, seq };
      }

      if (!res.ok || !json?.ok) {
        throw new Error(json?.error || `HTTP ${res.status}`);
      }

      state.appData = json;
      state.isLoading = false;
      state.isStale = false;
      state.staleReason = null;
      state.inputError = null;
      state.invalidField = null;
      state.lastSuccessAt = formatTaipeiTimestamp(json.scannedAt || json.clock?.iso);
      state.warningMessage = json.unresolvedCustom?.length
        ? `找不到自選代碼：${json.unresolvedCustom.join("、")}（請確認該股票有掛牌期貨）`
        : null;

      if (inFlightController === controller) {
        inFlightController = null;
      }
      emit();
      return { ok: true, data: json, seq };
    } catch (err) {
      if (seq !== state.latestScanSeq) {
        // Older superseded request failed or was aborted -> do NOT pollute latest state
        return { ok: false, staleIgnored: true, seq };
      }
      if (inFlightController === controller) {
        inFlightController = null;
      }
      state.isLoading = false;
      state.isStale = true;
      state.staleReason = `即時掃描失敗：${err?.message || err}`;
      state.warningMessage = null;
      emit();
      return { ok: false, error: state.staleReason, seq };
    }
  }

  return {
    state,
    getSnapshot,
    setFilter,
    setActiveCid,
    requestScan,
  };
}
