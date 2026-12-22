import {
  CAPITAL_MAX_NTD,
  CAPITAL_MIN_NTD,
  RISK_PCT_PCT_MAX,
  RISK_PCT_PCT_MIN,
  buildOrderNote,
  createRadarController,
  fmtPct,
  fmtPrice,
  resolveExecutionSpec,
  validateScanInputs,
} from "./radar-state.js";

const STORAGE_KEY = "tw_bb_hyst_prefs_v1";

let chartWin = 20;
let chartHoverIdx = -1;
let copyResetTimer = null;

const els = {
  strategySelect: document.getElementById("strategySelect"),
  modeSelect: document.getElementById("modeSelect"),
  customTickersInput: document.getElementById("customTickersInput"),
  applyCustomBtn: document.getElementById("applyCustomBtn"),
  capitalInput: document.getElementById("capitalInput"),
  riskPctInput: document.getElementById("riskPctInput"),
  refreshBtn: document.getElementById("refreshBtn"),
  themeToggleBtn: document.getElementById("themeToggleBtn"),
  marketSessionBadge: document.getElementById("marketSessionBadge"),
  scannedAtText: document.getElementById("scannedAtText"),
  strategyRuleText: document.getElementById("strategyRuleText"),
  strategyBenchText: document.getElementById("strategyBenchText"),
  kpiStrip: document.getElementById("kpiStrip"),
  statusBanner: document.getElementById("statusBanner"),
  dupGroupBanner: document.getElementById("dupGroupBanner"),
  tableSection: document.getElementById("tableSection"),
  staleBadge: document.getElementById("staleBadge"),
  tableCountText: document.getElementById("tableCountText"),
  signalTableBody: document.getElementById("signalTableBody"),
  recentFlipsList: document.getElementById("recentFlipsList"),
  recentFlipsCount: document.getElementById("recentFlipsCount"),
  kpiTotal: document.getElementById("kpiTotal"),
  kpiListedSub: document.getElementById("kpiListedSub"),
  kpiNewBuy: document.getElementById("kpiNewBuy"),
  kpiNewExit: document.getElementById("kpiNewExit"),
  kpiHold: document.getElementById("kpiHold"),
  kpiWatch: document.getElementById("kpiWatch"),
  drawerBackdrop: document.getElementById("drawerBackdrop"),
  detailDrawer: document.getElementById("detailDrawer"),
  closeDrawerBtn: document.getElementById("closeDrawerBtn"),
  drawerTitle: document.getElementById("drawerTitle"),
  drawerContract: document.getElementById("drawerContract"),
  drawerSub: document.getElementById("drawerSub"),
  drawerStaleNotice: document.getElementById("drawerStaleNotice"),
  drawerVerdictBox: document.getElementById("drawerVerdictBox"),
  drawerCanvas: document.getElementById("drawerCanvas"),
  drawerChartReadout: document.getElementById("drawerChartReadout"),
  drawerHorizonGrid: document.getElementById("drawerHorizonGrid"),
  drawerPlanList: document.getElementById("drawerPlanList"),
  copyPlanBtn: document.getElementById("copyPlanBtn"),
  copyReasonText: document.getElementById("copyReasonText"),
};

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function verdictMeta(it) {
  switch (it.verdict) {
    case "NEW_BUY":
      return { cls: "v-buy", text: "新進場做多" };
    case "ADD_BUY":
      return { cls: "v-buy", text: `加碼至 ${it.activeCount}/${it.totalHorizons}` };
    case "FULL_EXIT":
      return { cls: "v-exit", text: "全部清倉" };
    case "TRIM_EXIT":
      return { cls: "v-exit", text: `減碼至 ${it.activeCount}/${it.totalHorizons}` };
    case "HOLD_LONG":
      return { cls: "v-hold", text: `續抱 ${it.activeCount}/${it.totalHorizons}` };
    case "WATCH_NEAR_BUY":
      return { cls: "v-watch", text: "蓄勢逼近 +1σ" };
    default:
      return { cls: "v-flat", text: "空手避險" };
  }
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const p = JSON.parse(raw);
    if (p.strategy === "bb_multi_lo" || p.strategy === "bb20_lo") {
      els.strategySelect.value = p.strategy;
    }
    if (p.mode === "core" || p.mode === "dynamic") {
      els.modeSelect.value = p.mode;
    }
    if (typeof p.custom === "string") {
      els.customTickersInput.value = p.custom;
    }
    const capNum = Number(p.capital);
    if (Number.isFinite(capNum) && capNum >= CAPITAL_MIN_NTD && capNum <= CAPITAL_MAX_NTD) {
      els.capitalInput.value = String(capNum);
    }
    const riskNum = Number(p.riskPct);
    if (Number.isFinite(riskNum) && riskNum >= RISK_PCT_PCT_MIN && riskNum <= RISK_PCT_PCT_MAX) {
      els.riskPctInput.value = String(riskNum);
    }
    if (p.theme === "dark") applyTheme("dark");
  } catch {
    // ignore storage failures
  }
}

function saveValidPrefs(validPrefs) {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        strategy: validPrefs.strategy,
        mode: validPrefs.mode,
        custom: validPrefs.custom,
        capital: validPrefs.capital,
        riskPct: validPrefs.riskPct,
        theme: document.documentElement.getAttribute("data-theme") || "light",
      })
    );
  } catch {
    // ignore storage failures
  }
}

function saveThemePref() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const prev = raw ? JSON.parse(raw) : {};
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        ...prev,
        theme: document.documentElement.getAttribute("data-theme") || "light",
      })
    );
  } catch {
    // ignore
  }
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  els.themeToggleBtn.textContent = theme === "dark" ? "淺色" : "深色";
  const snap = controller.getSnapshot();
  if (snap.activeItem) drawChart(snap.activeItem);
}

const controller = createRadarController({
  fetcher: (url, init) => fetch(url, init),
  onValidPrefs: saveValidPrefs,
  onStateChange: renderAll,
});

function renderBanner(snap) {
  if (snap.isStale) {
    const tsPart = snap.lastSuccessAt ? `（最後成功：${snap.lastSuccessAt}）` : "";
    const reason = snap.staleReason || snap.inputError || "無法取得最新期交所資料";
    els.statusBanner.textContent = `⚠️ 資料已過期${tsPart}｜${reason}｜已鎖定停用「複製執行筆記」，請修正後重新掃描。`;
    els.statusBanner.classList.remove("hidden", "is-warn");
  } else if (snap.warningMessage) {
    els.statusBanner.textContent = snap.warningMessage;
    els.statusBanner.classList.remove("hidden");
    els.statusBanner.classList.add("is-warn");
  } else {
    els.statusBanner.classList.add("hidden");
    els.statusBanner.classList.remove("is-warn");
    els.statusBanner.textContent = "";
  }

  const dupGroups = snap.appData?.duplicateUnderlyingGroups || [];
  if (dupGroups.length > 0) {
    els.dupGroupBanner.innerHTML = dupGroups
      .map((g) => `<div>⚠️ ${esc(g.warning)}</div>`)
      .join("");
    els.dupGroupBanner.classList.remove("hidden");
  } else {
    els.dupGroupBanner.classList.add("hidden");
    els.dupGroupBanner.innerHTML = "";
  }
}

function renderTableSizingCell(it) {
  const es = resolveExecutionSpec(it);
  const rp = it.riskPlan || {};
  const perContractRisk = es.isUsingMiniAlternative
    ? (rp.miniEstimate?.riskPerContractNtd ?? 0)
    : (rp.riskPerContractNtd ?? 0);

  if (!es.verified) {
    return `<span class="neg">停用（未驗證）</span><div class="action-detail">契約乘數未驗證</div>`;
  }
  if (es.riskCapContracts <= 0) {
    return `<span class="neg">鎖定 0 口</span><div class="action-detail">單口 $${perContractRisk.toLocaleString()} 超預算</div>`;
  }
  if (it.verdict === "FULL_EXIT") {
    return `<span class="neg">平倉至 0 口</span><div class="action-detail">${esc(es.tradeContractName)} · ${esc(es.multiplierLabel)}</div>`;
  }
  if (es.actionContracts === 0) {
    return `<span class="muted">本次 0 口（空手）</span><div class="action-detail">上限參考 ${es.riskCapContracts} ${esc(es.unitText)}</div>`;
  }
  return `<strong>${es.actionContracts} ${esc(es.unitText)}</strong><div class="action-detail">${esc(es.multiplierLabel)} · 單口 $${perContractRisk.toLocaleString()}</div>`;
}

function renderAll(snap = controller.getSnapshot()) {
  // Control loading / validation state
  els.refreshBtn.disabled = snap.isLoading;
  els.refreshBtn.textContent = snap.isLoading ? "掃描中..." : "重新掃描";
  els.capitalInput.classList.toggle("is-invalid", snap.invalidField === "capital");
  els.riskPctInput.classList.toggle("is-invalid", snap.invalidField === "riskPct");

  // Stale framing persists across ALL KPI filter switches until a newer scan succeeds
  els.kpiStrip.classList.toggle("is-stale", snap.isStale);
  els.tableSection.classList.toggle("is-stale", snap.isStale);
  els.staleBadge.classList.toggle("hidden", !snap.isStale);
  els.detailDrawer.classList.toggle("is-stale", snap.isStale);

  renderBanner(snap);

  const data = snap.appData;
  if (!data) {
    els.tableCountText.textContent = snap.isLoading
      ? "讀取期交所即時資料中..."
      : snap.isStale
        ? "[連線失敗／參數無效] 尚無有效掃描資料"
        : "等待掃描";
    if (!snap.isLoading && snap.isStale) {
      els.signalTableBody.innerHTML = `<tr><td colspan="8" class="empty-cell">${esc(snap.staleReason || "擷取期交所資料失敗，請修正設定並點右上角「重新掃描」重試。")}</td></tr>`;
    }
    return;
  }

  const { clock, counts, strategyMeta, items, recentFlips } = data;

  els.marketSessionBadge.textContent = clock.isPreCloseWindow
    ? "13:15–13:45 尾盤確認"
    : clock.isDayOpen
      ? "日盤交易中"
      : "盤後最新收盤";
  els.marketSessionBadge.classList.toggle("is-open", Boolean(clock.isDayOpen));
  els.scannedAtText.textContent = snap.isStale
    ? `最後成功 ${snap.lastSuccessAt || "—"}（已過期）`
    : snap.lastSuccessAt || clock.iso.replace("T", " ").replace("+08:00", " TPE");

  els.strategyRuleText.textContent = `${strategyMeta.name}：${strategyMeta.rule}`;
  els.strategyBenchText.textContent = `${strategyMeta.benchmark10Y} ｜ ${strategyMeta.benchmark3YTaifex}`;

  els.kpiTotal.textContent = String(counts.total);
  els.kpiListedSub.textContent = `期交所掛牌 ${counts.totalListedTaifex} 檔`;
  els.kpiNewBuy.textContent = String(counts.newBuy);
  els.kpiNewExit.textContent = String(counts.newExit);
  els.kpiHold.textContent = String(counts.holdLong);
  els.kpiWatch.textContent = String(counts.watchNearBuy);

  const filtered = snap.filteredItems;
  const riskMeta = data.riskConfig
    ? `單筆預算 NT$${Number(data.riskConfig.riskBudgetNtd || 0).toLocaleString()} (${(Number(data.riskConfig.riskPct || 0) * 100).toFixed(1)}%)`
    : "";
  if (snap.isStale) {
    els.tableCountText.textContent = `[已過期｜最後成功 ${snap.lastSuccessAt || "—"}] 顯示 ${filtered.length} / ${items.length} 檔 · ${riskMeta}`;
  } else if (snap.isLoading) {
    els.tableCountText.textContent = `[更新中...] 顯示 ${filtered.length} / ${items.length} 檔（資料日 ${items[0]?.lastDate || "—"}）`;
  } else {
    els.tableCountText.textContent = `顯示 ${filtered.length} / ${items.length} 檔（資料日 ${items[0]?.lastDate || "—"} · ${riskMeta}）`;
  }

  if (filtered.length === 0) {
    els.signalTableBody.innerHTML = `<tr><td colspan="8" class="empty-cell">此篩選條件目前無標的，請切換上方統計卡片檢視其他狀態。</td></tr>`;
  } else {
    els.signalTableBody.innerHTML = filtered
      .map((it) => {
        const vm = verdictMeta(it);
        const diffCls = it.diff > 0 ? "pos" : it.diff < 0 ? "neg" : "muted";
        const lamps = it.horizons
          .map((h) => {
            const cls =
              h.flip === "BUY"
                ? "h-lamp is-flip-buy"
                : h.flip === "EXIT"
                  ? "h-lamp is-flip-exit"
                  : h.state === 1
                    ? "h-lamp is-on"
                    : "h-lamp";
            return `<span class="${cls}" title="${h.win}日 MA=${fmtPrice(h.ma)} / +1σ=${fmtPrice(h.upper)} / -1σ=${fmtPrice(h.lower)}">${h.win}D</span>`;
          })
          .join("");

        const entryStr =
          it.nearestEntryBand != null
            ? `${fmtPrice(it.nearestEntryBand)}<div class="action-detail mono">${it.entryGapPct != null ? (it.entryGapPct > 0 ? `差 +${it.entryGapPct}%` : `已站上`) : ""}</div>`
            : `<span class="muted">全滿</span>`;

        const exitStr =
          it.nearestExitBand != null
            ? `${fmtPrice(it.nearestExitBand)}<div class="action-detail mono pos">緩衝 ${it.exitBufferPct ?? "—"}%</div>`
            : `<span class="muted">空手</span>`;

        const sizingHtml = renderTableSizingCell(it);
        const customTag = it.isCustom ? `<span class="tag-custom">自選</span>` : "";
        const liqTag = it.liquidityWarn ? `<span class="tag-warn">注意價差/量</span>` : "";
        const dupTag = it.sameUnderlyingGroup ? `<span class="tag-warn" title="${esc(it.sameUnderlyingGroup.warning)}">同標的重複</span>` : "";
        const es = resolveExecutionSpec(it);
        const contractSub =
          it.cid === "TX"
            ? `${esc(it.cid)} · 報價 ${esc(es.quoteSourceCode)} → 交易 ${esc(es.tradeContractCode)}`
            : `${esc(it.cid)}${it.stockId ? ` / ${esc(it.stockId)}` : ""} · ${esc(it.contractCode)} · ${esc(it.sector)}`;

        return `
          <tr data-cid="${esc(it.cid)}">
            <td>
              <div class="ticker-main">${esc(it.name)} ${customTag} ${dupTag} ${liqTag}</div>
              <div class="ticker-sub mono">${contractSub}</div>
            </td>
            <td class="num mono">
              <strong>${fmtPrice(it.lastPrice)}</strong>
              <div class="action-detail ${diffCls}">${fmtPct(it.diffRate)}</div>
            </td>
            <td>
              <span class="verdict-pill ${vm.cls}">${esc(vm.text)}</span>
              <div class="action-detail">${esc(it.actionLabel)}</div>
            </td>
            <td class="center">
              <div class="lights-row">${lamps}<span class="alloc-badge mono">${it.activeCount}/${it.totalHorizons}</span></div>
            </td>
            <td class="num mono">${entryStr}</td>
            <td class="num mono">${exitStr}</td>
            <td class="num mono">
              <div>${(it.volume || 0).toLocaleString()} 口</div>
              <div class="action-detail">均 ${(it.avgVol20 || 0).toLocaleString()} · 差 ${it.spreadPct != null ? `${it.spreadPct}%` : "—"}</div>
            </td>
            <td class="num mono">${sizingHtml}</td>
          </tr>
        `;
      })
      .join("");
  }

  // Recent Flips
  els.recentFlipsCount.textContent = `${recentFlips.length} 筆事件`;
  if (recentFlips.length === 0) {
    els.recentFlipsList.innerHTML = `<div class="muted" style="padding:12px 0">近 20 日無通道翻轉紀錄</div>`;
  } else {
    els.recentFlipsList.innerHTML = recentFlips
      .slice(0, 18)
      .map((f) => {
        const isBuy = f.type === "BUY";
        return `
          <div class="flip-item">
            <div>
              <span class="verdict-pill ${isBuy ? "v-buy" : "v-exit"}" style="padding:1px 6px;font-size:11px;margin-right:6px;">${isBuy ? "突破 +1σ" : "跌破 -1σ"}</span>
              <strong>${esc(f.name)}</strong> <span class="mono muted">${esc(f.cid)} · ${f.win}D</span>
            </div>
            <div class="mono muted">${esc(f.date)} · @${fmtPrice(f.price)}</div>
          </div>
        `;
      })
      .join("");
  }

  // Refresh open drawer so stale/loading/copy lock and updated data reflect immediately
  if (snap.activeItem) {
    renderDrawer(snap);
  }
}

function openDrawer(cid) {
  const snap = controller.getSnapshot();
  if (!snap.appData) return;
  const exists = snap.appData.items.some((x) => x.cid === cid);
  if (!exists) return;
  chartHoverIdx = -1;
  els.drawerBackdrop.classList.remove("hidden");
  els.detailDrawer.classList.remove("hidden");
  controller.setActiveCid(cid);
}

function closeDrawer() {
  if (copyResetTimer) {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
  els.drawerBackdrop.classList.add("hidden");
  els.detailDrawer.classList.add("hidden");
  controller.setActiveCid(null);
}

function renderDrawer(snap = controller.getSnapshot()) {
  const it = snap.activeItem;
  if (!it) return;
  const vm = verdictMeta(it);
  const es = resolveExecutionSpec(it);
  const rp = it.riskPlan || {};
  const perContractRisk = es.isUsingMiniAlternative
    ? (rp.miniEstimate?.riskPerContractNtd ?? 0)
    : (rp.riskPerContractNtd ?? 0);

  els.drawerTitle.textContent = `${it.name} (${it.cid}${it.stockId ? `/${it.stockId}` : ""})`;
  els.drawerContract.textContent = es.verified
    ? `${es.tradeContractCode || it.contractCode}`
    : `${it.contractCode} · 未驗證`;
  els.drawerSub.textContent = `現價 ${fmtPrice(it.lastPrice)} (${fmtPct(it.diffRate)}) · 資料日 ${it.lastDate} · 換月次數 ${it.rolloverCount}`;

  // Stale notice inside drawer
  if (snap.isStale) {
    const tsPart = snap.lastSuccessAt ? `（最後成功：${snap.lastSuccessAt}）` : "";
    els.drawerStaleNotice.textContent = `⚠️ 過期資料鎖定${tsPart}：${snap.staleReason || "目前資料可能不符最新風控參數，已停用複製。"}`;
    els.drawerStaleNotice.classList.remove("hidden");
  } else {
    els.drawerStaleNotice.classList.add("hidden");
    els.drawerStaleNotice.textContent = "";
  }

  els.drawerVerdictBox.className = `verdict-banner ${vm.cls}`;
  els.drawerVerdictBox.textContent = `${vm.text} ｜ ${it.actionLabel}`;

  els.drawerHorizonGrid.innerHTML = it.horizons
    .map((h) => {
      const badge =
        h.flip === "BUY"
          ? `<span class="verdict-pill v-buy">今日翻多</span>`
          : h.flip === "EXIT"
            ? `<span class="verdict-pill v-exit">今日平倉</span>`
            : h.state === 1
              ? `<span class="verdict-pill v-hold">多頭續抱</span>`
              : `<span class="verdict-pill v-flat">空手</span>`;
      return `
        <div class="h-detail-box mono">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
            <strong>${h.win} 日通道</strong>
            ${badge}
          </div>
          <div>+1σ 進場：<strong>${fmtPrice(h.upper)}</strong></div>
          <div class="muted">中軌 MA ：${fmtPrice(h.ma)}</div>
          <div>-1σ 退場：<strong>${fmtPrice(h.lower)}</strong></div>
        </div>
      `;
    })
    .join("");

  // Copy button state (enforces loading / stale / unverified locks)
  if (copyResetTimer) {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
  const copyState = snap.copyState;
  els.copyPlanBtn.disabled = !copyState.enabled;
  els.copyPlanBtn.textContent = copyState.label;
  if (copyState.reason) {
    els.copyReasonText.textContent = copyState.reason;
    els.copyReasonText.classList.remove("hidden");
  } else {
    els.copyReasonText.textContent = "";
    els.copyReasonText.classList.add("hidden");
  }

  let actionContractsHtml;
  if (!es.verified) {
    actionContractsHtml = `<span class="neg">停用（${esc(es.blockOrderReason || "乘數未驗證")}）</span>`;
  } else if (it.verdict === "FULL_EXIT") {
    actionContractsHtml = `<span class="neg">0 口（明日開盤全數平倉）</span>`;
  } else if (es.actionContracts === 0 && it.activeCount === 0) {
    actionContractsHtml = `<span class="muted">0 口（空手觀望，不開倉）</span>`;
  } else if (es.riskCapContracts <= 0) {
    actionContractsHtml = `<span class="neg">鎖定 0 口（單口風險超預算）</span>`;
  } else {
    actionContractsHtml = `<span class="pos">${es.actionContracts} ${esc(es.unitText)}</span>`;
  }

  let capContractsHtml;
  if (!es.verified) {
    capContractsHtml = `<span class="neg">未驗證</span>`;
  } else if (es.riskCapContracts > 0) {
    capContractsHtml = `${es.riskCapContracts} ${esc(es.unitText)}（單口 $${perContractRisk.toLocaleString()}）`;
  } else {
    capContractsHtml = `<span class="neg">鎖定 0 口（單口 $${(rp.riskPerContractNtd || 0).toLocaleString()} &gt; 預算 $${(rp.riskBudgetNtd || 0).toLocaleString()}）</span>`;
  }

  const miniNoteRow = es.isUsingMiniAlternative
    ? `<div class="plan-row plan-row-wide"><span class="plan-k">小型股期替代（期交所實際掛牌）</span><span class="plan-v pos">標準契約超預算，已切換至 ${esc(es.tradeContractName)} [${esc(es.tradeContractCode)}]（100 股/口）</span></div>`
    : "";

  const dupRow = it.sameUnderlyingGroup
    ? `<div class="plan-row plan-row-wide plan-row-warn"><span class="plan-k">同標的重複曝險提醒</span><span class="plan-v">${esc(it.sameUnderlyingGroup.warning)}</span></div>`
    : "";

  els.drawerPlanList.innerHTML = `
    <div class="plan-row"><span class="plan-k">行情來源代碼</span><span class="plan-v">${esc(es.quoteSourceLabel)}</span></div>
    <div class="plan-row"><span class="plan-k">實際交易契約</span><span class="plan-v ${es.verified ? "" : "neg"}">${es.verified ? `${esc(es.tradeContractName)} [${esc(es.tradeContractCode)}]` : "未驗證（停用下單）"}</span></div>
    <div class="plan-row"><span class="plan-k">契約乘數</span><span class="plan-v">${esc(es.multiplierLabel)}</span></div>
    <div class="plan-row"><span class="plan-k">建議目標倉位強度</span><span class="plan-v">${it.activeCount} / ${it.totalHorizons}（${it.allocationPct}%）</span></div>
    <div class="plan-row"><span class="plan-k">本次建議口數</span><span class="plan-v">${actionContractsHtml}</span></div>
    <div class="plan-row"><span class="plan-k">風險上限參考（若觸發滿倉）</span><span class="plan-v">${capContractsHtml}</span></div>
    <div class="plan-row"><span class="plan-k">結構防線距離（現價至 -1σ）</span><span class="plan-v">${fmtPrice(it.stopDist)}（${it.stopPct ?? "—"}%）</span></div>
    <div class="plan-row"><span class="plan-k">單筆風險預算</span><span class="plan-v">NT$ ${(rp.riskBudgetNtd || 0).toLocaleString()}（${((rp.riskPct || 0) * 100).toFixed(1)}%）</span></div>
    <div class="plan-row plan-row-wide"><span class="plan-k">流動性檢核（量 / 委買賣價差）</span><span class="plan-v ${it.liquidityWarn ? "neg" : "pos"}">均量 ${(it.avgVol20 || 0).toLocaleString()} 口 / 差 ${it.spreadPct != null ? `${it.spreadPct}%` : "—"}</span></div>
    ${miniNoteRow}
    ${dupRow}
  `;

  drawChart(it);
}

function drawChart(it = controller.getSnapshot().activeItem) {
  if (!it || !it.chartBars?.length) return;
  const canvas = els.drawerCanvas;
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(280, Math.round(rect.width));
  const h = Math.round(rect.height || 230);
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const cs = getComputedStyle(document.documentElement);
  const cInk = cs.getPropertyValue("--ink").trim();
  const cMuted = cs.getPropertyValue("--ink-muted").trim();
  const cBorder = cs.getPropertyValue("--border").trim();
  const cUp = cs.getPropertyValue("--accent").trim();
  const cDn = cs.getPropertyValue("--watch").trim();
  const cBuy = cs.getPropertyValue("--buy").trim();
  const cExit = cs.getPropertyValue("--exit").trim();

  const bars = it.chartBars;
  const N = bars.length;
  const uKey = chartWin === 50 ? "u50" : "u20";
  const lKey = chartWin === 50 ? "l50" : "l20";
  const sKey = chartWin === 50 ? "s50" : "s20";
  const fKey = chartWin === 50 ? "f50" : "f20";

  let minY = Infinity;
  let maxY = -Infinity;
  for (const b of bars) {
    if (b.c != null) { minY = Math.min(minY, b.c); maxY = Math.max(maxY, b.c); }
    if (b[uKey] != null) maxY = Math.max(maxY, b[uKey]);
    if (b[lKey] != null) minY = Math.min(minY, b[lKey]);
  }
  const margin = Math.max(1, (maxY - minY) * 0.08);
  minY -= margin;
  maxY += margin;

  const pad = { l: 54, r: 12, t: 14, b: 24 };
  const cw = w - pad.l - pad.r;
  const ch = h - pad.t - pad.b;
  const xOf = (i) => pad.l + (i / Math.max(1, N - 1)) * cw;
  const yOf = (v) => pad.t + (1 - (v - minY) / (maxY - minY)) * ch;

  // Grid
  ctx.font = "11px 'JetBrains Mono', monospace";
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (let g = 0; g <= 4; g++) {
    const val = minY + ((maxY - minY) * g) / 4;
    const y = yOf(val);
    ctx.strokeStyle = cBorder;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.l, y);
    ctx.lineTo(w - pad.r, y);
    ctx.stroke();
    ctx.fillStyle = cMuted;
    ctx.fillText(fmtPrice(val), pad.l - 6, y);
  }

  // Shaded hold zones
  let runStart = -1;
  for (let i = 0; i <= N; i++) {
    const on = i < N && bars[i][sKey] === 1;
    if (on && runStart < 0) runStart = i;
    if (!on && runStart >= 0) {
      const x0 = xOf(runStart);
      const x1 = xOf(i - 1);
      ctx.fillStyle = cBuy;
      ctx.globalAlpha = 0.12;
      ctx.fillRect(x0, pad.t, Math.max(3, x1 - x0), ch);
      ctx.globalAlpha = 1;
      runStart = -1;
    }
  }

  // Upper & lower dashed bands
  const drawLine = (key, color, dash) => {
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < N; i++) {
      const v = bars[i][key];
      if (v == null) continue;
      const x = xOf(i);
      const y = yOf(v);
      if (!started) { ctx.moveTo(x, y); started = true; }
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = dash ? 1.4 : 2;
    ctx.setLineDash(dash || []);
    ctx.stroke();
    ctx.setLineDash([]);
  };

  drawLine(uKey, cUp, [4, 3]);
  drawLine(lKey, cDn, [4, 3]);
  drawLine("c", cInk, null);

  // Flip markers
  for (let i = 0; i < N; i++) {
    const fl = bars[i][fKey];
    if (!fl) continue;
    const x = xOf(i);
    const y = yOf(bars[i].c);
    ctx.fillStyle = fl === "BUY" ? cBuy : cExit;
    ctx.beginPath();
    if (fl === "BUY") {
      ctx.moveTo(x, y - 6);
      ctx.lineTo(x - 5.5, y + 5);
      ctx.lineTo(x + 5.5, y + 5);
    } else {
      ctx.moveTo(x, y + 6);
      ctx.lineTo(x - 5.5, y - 5);
      ctx.lineTo(x + 5.5, y - 5);
    }
    ctx.closePath();
    ctx.fill();
  }

  // X-axis labels
  ctx.fillStyle = cMuted;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  const step = Math.max(1, Math.floor(N / 5));
  for (let i = 0; i < N; i += step) {
    ctx.fillText(bars[i].d.slice(5), xOf(i), h - 16);
  }

  // Crosshair hover
  if (chartHoverIdx >= 0 && chartHoverIdx < N) {
    const b = bars[chartHoverIdx];
    const x = xOf(chartHoverIdx);
    ctx.strokeStyle = cMuted;
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.moveTo(x, pad.t);
    ctx.lineTo(x, h - pad.b);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = cInk;
    ctx.beginPath();
    ctx.arc(x, yOf(b.c), 3.5, 0, Math.PI * 2);
    ctx.fill();
    els.drawerChartReadout.textContent = `${b.d} · 收 ${fmtPrice(b.c)} · +1σ ${fmtPrice(b[uKey])} · -1σ ${fmtPrice(b[lKey])}`;
  } else {
    const last = bars[N - 1];
    els.drawerChartReadout.textContent = `${last.d} · 收 ${fmtPrice(last.c)} · +1σ ${fmtPrice(last[uKey])} · -1σ ${fmtPrice(last[lKey])}`;
  }
}

function triggerScan() {
  return controller.requestScan({
    mode: els.modeSelect.value,
    strategy: els.strategySelect.value,
    custom: els.customTickersInput.value.trim(),
    capitalRaw: els.capitalInput.value,
    riskPctPctRaw: els.riskPctInput.value,
  });
}

// Event Wiring
els.signalTableBody.addEventListener("click", (e) => {
  const row = e.target.closest("tr[data-cid]");
  if (row) openDrawer(row.getAttribute("data-cid"));
});

document.querySelectorAll(".kpi-tile").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".kpi-tile").forEach((b) => b.classList.remove("is-active"));
    btn.classList.add("is-active");
    controller.setFilter(btn.getAttribute("data-filter") || "ALL");
  });
});

els.strategySelect.addEventListener("change", triggerScan);
els.modeSelect.addEventListener("change", triggerScan);
els.refreshBtn.addEventListener("click", triggerScan);
els.applyCustomBtn.addEventListener("click", triggerScan);
els.customTickersInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") triggerScan();
});
els.capitalInput.addEventListener("change", triggerScan);
els.riskPctInput.addEventListener("change", triggerScan);
els.capitalInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") triggerScan();
});
els.riskPctInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") triggerScan();
});

// Highlight invalid inputs immediately while typing without silently falling back
const syncLiveInputValidity = () => {
  const check = validateScanInputs({
    capitalRaw: els.capitalInput.value,
    riskPctPctRaw: els.riskPctInput.value,
  });
  els.capitalInput.classList.toggle("is-invalid", !check.ok && check.field === "capital");
  els.riskPctInput.classList.toggle("is-invalid", !check.ok && check.field === "riskPct");
};
els.capitalInput.addEventListener("input", syncLiveInputValidity);
els.riskPctInput.addEventListener("input", syncLiveInputValidity);

els.themeToggleBtn.addEventListener("click", () => {
  const cur = document.documentElement.getAttribute("data-theme") || "light";
  applyTheme(cur === "dark" ? "light" : "dark");
  saveThemePref();
});

els.closeDrawerBtn.addEventListener("click", closeDrawer);
els.drawerBackdrop.addEventListener("click", closeDrawer);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && controller.getSnapshot().activeItem) closeDrawer();
});

document.querySelectorAll(".chip-btn[data-chart-win]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".chip-btn[data-chart-win]").forEach((b) => b.classList.remove("is-active"));
    btn.classList.add("is-active");
    chartWin = Number(btn.getAttribute("data-chart-win")) || 20;
    drawChart();
  });
});

const handleCanvasMove = (clientX) => {
  const it = controller.getSnapshot().activeItem;
  if (!it?.chartBars?.length) return;
  const rect = els.drawerCanvas.getBoundingClientRect();
  const padL = 54;
  const padR = 12;
  const frac = (clientX - rect.left - padL) / Math.max(1, rect.width - padL - padR);
  const N = it.chartBars.length;
  chartHoverIdx = Math.max(0, Math.min(N - 1, Math.round(frac * (N - 1))));
  drawChart(it);
};
els.drawerCanvas.addEventListener("mousemove", (e) => handleCanvasMove(e.clientX));
els.drawerCanvas.addEventListener("touchmove", (e) => {
  if (e.touches[0]) handleCanvasMove(e.touches[0].clientX);
}, { passive: true });
els.drawerCanvas.addEventListener("mouseleave", () => {
  chartHoverIdx = -1;
  drawChart();
});

els.copyPlanBtn.addEventListener("click", async () => {
  // Re-verify live DOM inputs are valid and match the currently displayed scan riskConfig
  const liveInputCheck = validateScanInputs({
    capitalRaw: els.capitalInput.value,
    riskPctPctRaw: els.riskPctInput.value,
  });
  const snap = controller.getSnapshot();
  if (!liveInputCheck.ok) {
    await triggerScan();
    return;
  }
  const rc = snap.appData?.riskConfig;
  if (
    rc &&
    (Math.abs(Number(rc.capitalNtd) - liveInputCheck.capitalNtd) > 0.5 ||
      Math.abs(Number(rc.riskPct) - liveInputCheck.riskPctDecimal) > 1e-6)
  ) {
    await triggerScan();
    return;
  }

  if (!snap.activeItem || !snap.copyState.enabled) return;

  const txt = buildOrderNote(snap.activeItem, snap.appData?.riskConfig);
  if (!txt) return;

  try {
    await navigator.clipboard.writeText(txt);
    els.copyPlanBtn.textContent = "已複製 ✓";
    if (copyResetTimer) clearTimeout(copyResetTimer);
    copyResetTimer = setTimeout(() => {
      copyResetTimer = null;
      const latest = controller.getSnapshot();
      els.copyPlanBtn.disabled = !latest.copyState.enabled;
      els.copyPlanBtn.textContent = latest.copyState.label;
    }, 1800);
  } catch {
    els.copyPlanBtn.textContent = "複製失敗";
  }
});

window.addEventListener("resize", () => {
  const snap = controller.getSnapshot();
  if (snap.activeItem) drawChart(snap.activeItem);
});

loadPrefs();
triggerScan();
