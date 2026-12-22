const STORAGE_KEY = "tw_bb_hyst_prefs_v1";

let appData = null;
let activeFilter = "ALL";
let activeItem = null;
let chartWin = 20;
let chartHoverIdx = -1;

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
  statusBanner: document.getElementById("statusBanner"),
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
  drawerVerdictBox: document.getElementById("drawerVerdictBox"),
  drawerCanvas: document.getElementById("drawerCanvas"),
  drawerChartReadout: document.getElementById("drawerChartReadout"),
  drawerHorizonGrid: document.getElementById("drawerHorizonGrid"),
  drawerPlanList: document.getElementById("drawerPlanList"),
  copyPlanBtn: document.getElementById("copyPlanBtn"),
};

function loadPrefs() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const p = JSON.parse(raw);
    if (p.strategy) els.strategySelect.value = p.strategy;
    if (p.mode) els.modeSelect.value = p.mode;
    if (typeof p.custom === "string") els.customTickersInput.value = p.custom;
    if (p.capital) els.capitalInput.value = p.capital;
    if (p.riskPct) els.riskPctInput.value = p.riskPct;
    if (p.theme === "dark") applyTheme("dark");
  } catch {
    // ignore storage failures
  }
}

function savePrefs() {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        strategy: els.strategySelect.value,
        mode: els.modeSelect.value,
        custom: els.customTickersInput.value.trim(),
        capital: Number(els.capitalInput.value) || 1400000,
        riskPct: Number(els.riskPctInput.value) || 1.0,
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
  if (activeItem) drawChart();
}

function fmtPrice(v) {
  if (v == null || !Number.isFinite(Number(v))) return "—";
  const n = Number(v);
  return n >= 1000
    ? n.toLocaleString("en-US", { maximumFractionDigits: 1 })
    : n.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function fmtPct(v, sign = true) {
  if (v == null || !Number.isFinite(Number(v))) return "—";
  const n = Number(v);
  return `${sign && n > 0 ? "+" : ""}${n.toFixed(2)}%`;
}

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

function showStatus(msg) {
  if (!msg) {
    els.statusBanner.classList.add("hidden");
    els.statusBanner.textContent = "";
  } else {
    els.statusBanner.classList.remove("hidden");
    els.statusBanner.textContent = msg;
  }
}

async function fetchScan() {
  savePrefs();
  els.refreshBtn.disabled = true;
  els.refreshBtn.textContent = "掃描中...";
  showStatus("");

  const params = new URLSearchParams({
    mode: els.modeSelect.value,
    strategy: els.strategySelect.value,
    custom: els.customTickersInput.value.trim(),
    capital: String(Number(els.capitalInput.value) || 1400000),
    riskPct: String((Number(els.riskPctInput.value) || 1.0) / 100),
  });

  try {
    const res = await fetch(`/api/scan-bb?${params.toString()}`, { cache: "no-store" });
    const json = await res.json();
    if (!res.ok || !json?.ok) {
      throw new Error(json?.error || `HTTP ${res.status}`);
    }
    appData = json;
    renderAll();
    if (json.unresolvedCustom?.length) {
      showStatus(`找不到自選代碼：${json.unresolvedCustom.join("、")}（請確認該股票有掛牌期貨）`);
    }
  } catch (err) {
    showStatus(`即時掃描失敗：${err?.message || err}`);
    els.signalTableBody.innerHTML = `<tr><td colspan="8" class="empty-cell">擷取期交所資料失敗，請點右上角「重新掃描」重試。</td></tr>`;
  } finally {
    els.refreshBtn.disabled = false;
    els.refreshBtn.textContent = "重新掃描";
  }
}

function filterItems(items) {
  if (activeFilter === "BUY") return items.filter((i) => i.verdict === "NEW_BUY" || i.verdict === "ADD_BUY");
  if (activeFilter === "EXIT") return items.filter((i) => i.verdict === "FULL_EXIT" || i.verdict === "TRIM_EXIT");
  if (activeFilter === "HOLD") return items.filter((i) => i.verdict === "HOLD_LONG");
  if (activeFilter === "WATCH") return items.filter((i) => i.verdict === "WATCH_NEAR_BUY");
  return items;
}

function renderAll() {
  if (!appData) return;
  const { clock, counts, strategyMeta, items, recentFlips } = appData;

  els.marketSessionBadge.textContent = clock.isPreCloseWindow
    ? "13:15–13:45 尾盤確認"
    : clock.isDayOpen
      ? "日盤交易中"
      : "盤後最新收盤";
  els.marketSessionBadge.classList.toggle("is-open", Boolean(clock.isDayOpen));
  els.scannedAtText.textContent = clock.iso.replace("T", " ").replace("+08:00", " TPE");

  els.strategyRuleText.textContent = `${strategyMeta.name}：${strategyMeta.rule}`;
  els.strategyBenchText.textContent = `${strategyMeta.benchmark10Y} ｜ ${strategyMeta.benchmark3YTaifex}`;

  els.kpiTotal.textContent = String(counts.total);
  els.kpiListedSub.textContent = `期交所掛牌 ${counts.totalListedTaifex} 檔`;
  els.kpiNewBuy.textContent = String(counts.newBuy);
  els.kpiNewExit.textContent = String(counts.newExit);
  els.kpiHold.textContent = String(counts.holdLong);
  els.kpiWatch.textContent = String(counts.watchNearBuy);

  const filtered = filterItems(items);
  els.tableCountText.textContent = `顯示 ${filtered.length} / ${items.length} 檔（資料日 ${items[0]?.lastDate || "—"}）`;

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

        const rp = it.riskPlan;
        let sizingHtml = "—";
        if (rp) {
          if (!rp.riskLocked) {
            const unit = it.cid === "TX" ? "口微台" : it.defaultShares === 100 ? "口小型" : "口";
            sizingHtml = `<strong>${rp.maxContracts} ${unit}</strong><div class="action-detail">單口風險 $${(rp.riskPerContractNtd || 0).toLocaleString()}</div>`;
          } else if (rp.miniEstimate && rp.miniEstimate.maxContracts > 0) {
            sizingHtml = `<span class="pos">小型 ${rp.miniEstimate.maxContracts} 口</span><div class="action-detail">標準口超預算</div>`;
          } else {
            sizingHtml = `<span class="neg">鎖定 0 口</span><div class="action-detail">單口風險超預算</div>`;
          }
        }

        const customTag = it.isCustom ? `<span class="tag-custom">自選</span>` : "";
        const liqTag = it.liquidityWarn ? `<span class="tag-warn">注意價差/量</span>` : "";

        return `
          <tr data-cid="${esc(it.cid)}">
            <td>
              <div class="ticker-main">${esc(it.name)} ${customTag} ${liqTag}</div>
              <div class="ticker-sub mono">${esc(it.cid)}${it.stockId ? ` / ${esc(it.stockId)}` : ""} · ${esc(it.contractCode)} · ${esc(it.sector)}</div>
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

  // Refresh open drawer if matching cid still exists
  if (activeItem) {
    const updated = items.find((x) => x.cid === activeItem.cid);
    if (updated) {
      activeItem = updated;
      renderDrawer();
    }
  }
}

function openDrawer(cid) {
  if (!appData) return;
  const it = appData.items.find((x) => x.cid === cid);
  if (!it) return;
  activeItem = it;
  chartHoverIdx = -1;
  els.drawerBackdrop.classList.remove("hidden");
  els.detailDrawer.classList.remove("hidden");
  renderDrawer();
}

function closeDrawer() {
  activeItem = null;
  els.drawerBackdrop.classList.add("hidden");
  els.detailDrawer.classList.add("hidden");
}

function renderDrawer() {
  const it = activeItem;
  if (!it) return;
  const vm = verdictMeta(it);

  els.drawerTitle.textContent = `${it.name} (${it.cid}${it.stockId ? `/${it.stockId}` : ""})`;
  els.drawerContract.textContent = it.contractCode;
  els.drawerSub.textContent = `現價 ${fmtPrice(it.lastPrice)} (${fmtPct(it.diffRate)}) · 資料日 ${it.lastDate} · 換月次數 ${it.rolloverCount}`;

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

  const rp = it.riskPlan || {};
  const miniRow = rp.miniEstimate
    ? `<div class="plan-row"><span class="plan-k">小型股期 (100股) 替代試算</span><span class="plan-v pos">可下 ${rp.miniEstimate.maxContracts} 口（單口風險 $${rp.miniEstimate.riskPerContractNtd.toLocaleString()}）</span></div>`
    : "";

  els.drawerPlanList.innerHTML = `
    <div class="plan-row"><span class="plan-k">建議目標倉位強度</span><span class="plan-v">${it.activeCount} / ${it.totalHorizons}（${it.allocationPct}%）</span></div>
    <div class="plan-row"><span class="plan-k">結構防線距離（現價至 -1σ）</span><span class="plan-v">${fmtPrice(it.stopDist)}（${it.stopPct ?? "—"}%）</span></div>
    <div class="plan-row"><span class="plan-k">單筆風險預算</span><span class="plan-v">NT$ ${(rp.riskBudgetNtd || 0).toLocaleString()}</span></div>
    <div class="plan-row"><span class="plan-k">標準契約建議口數</span><span class="plan-v ${rp.riskLocked ? "neg" : "pos"}">${rp.riskLocked ? "鎖定 0 口（超預算）" : `${rp.maxContracts} 口（單口 $${(rp.riskPerContractNtd || 0).toLocaleString()}）`}</span></div>
    ${miniRow}
    <div class="plan-row"><span class="plan-k">流動性檢核（量 / 委買賣價差）</span><span class="plan-v ${it.liquidityWarn ? "neg" : "pos"}">均量 ${(it.avgVol20 || 0).toLocaleString()} 口 / 差 ${it.spreadPct != null ? `${it.spreadPct}%` : "—"}</span></div>
  `;

  drawChart();
}

function drawChart() {
  const it = activeItem;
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

// Event Wiring
els.signalTableBody.addEventListener("click", (e) => {
  const row = e.target.closest("tr[data-cid]");
  if (row) openDrawer(row.getAttribute("data-cid"));
});

document.querySelectorAll(".kpi-tile").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".kpi-tile").forEach((b) => b.classList.remove("is-active"));
    btn.classList.add("is-active");
    activeFilter = btn.getAttribute("data-filter") || "ALL";
    renderAll();
  });
});

els.strategySelect.addEventListener("change", fetchScan);
els.modeSelect.addEventListener("change", fetchScan);
els.refreshBtn.addEventListener("click", fetchScan);
els.applyCustomBtn.addEventListener("click", fetchScan);
els.customTickersInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") fetchScan();
});
els.capitalInput.addEventListener("change", fetchScan);
els.riskPctInput.addEventListener("change", fetchScan);

els.themeToggleBtn.addEventListener("click", () => {
  const cur = document.documentElement.getAttribute("data-theme") || "light";
  applyTheme(cur === "dark" ? "light" : "dark");
  savePrefs();
});

els.closeDrawerBtn.addEventListener("click", closeDrawer);
els.drawerBackdrop.addEventListener("click", closeDrawer);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && activeItem) closeDrawer();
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
  if (!activeItem?.chartBars?.length) return;
  const rect = els.drawerCanvas.getBoundingClientRect();
  const padL = 54;
  const padR = 12;
  const frac = (clientX - rect.left - padL) / Math.max(1, rect.width - padL - padR);
  const N = activeItem.chartBars.length;
  chartHoverIdx = Math.max(0, Math.min(N - 1, Math.round(frac * (N - 1))));
  drawChart();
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
  if (!activeItem) return;
  const it = activeItem;
  const rp = it.riskPlan || {};
  const txt = [
    `【布林遲滯實戰計畫】${it.name} (${it.cid}/${it.stockId || "—"}) [${it.contractCode}]`,
    `資料日：${it.lastDate}｜最新價：${fmtPrice(it.lastPrice)} (${fmtPct(it.diffRate)})`,
    `動作判讀：${it.actionLabel}｜建議倉位：${it.activeCount}/${it.totalHorizons}`,
    `進場線(+1σ)：${fmtPrice(it.nearestEntryBand)}｜退場防線(-1σ)：${fmtPrice(it.nearestExitBand)}`,
    `建議口數：${rp.riskLocked ? (rp.miniEstimate ? `改用小型期 ${rp.miniEstimate.maxContracts} 口` : "鎖定 0 口") : `${rp.maxContracts} 口`}`,
  ].join("\n");
  try {
    await navigator.clipboard.writeText(txt);
    els.copyPlanBtn.textContent = "已複製 ✓";
    setTimeout(() => { els.copyPlanBtn.textContent = "複製執行筆記"; }, 1800);
  } catch {
    els.copyPlanBtn.textContent = "複製失敗";
  }
});

window.addEventListener("resize", () => {
  if (activeItem) drawChart();
});

loadPrefs();
fetchScan();
