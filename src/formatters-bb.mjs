import { escapeHtml } from "./notify.mjs";

export const BB_RADAR_URL = "https://tw-bb-hyst-radar.vercel.app";

function fmt(v) {
  if (v == null || !Number.isFinite(Number(v))) return "—";
  const n = Number(v);
  return n >= 1000
    ? n.toLocaleString("en-US", { maximumFractionDigits: 1 })
    : n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function fmtPct(v) {
  if (v == null || !Number.isFinite(Number(v))) return "—";
  const n = Number(v);
  return `${n > 0 ? "+" : ""}${n.toFixed(2)}%`;
}

function fmtLights(it) {
  return (it.horizons || [])
    .map((h) => {
      const mark = h.flip === "BUY" ? "🟢" : h.flip === "EXIT" ? "🔴" : h.state === 1 ? "●" : "○";
      return `${h.win}D:${mark}`;
    })
    .join(" ");
}

function fmtSizing(it) {
  const es = it.executionSpec;
  const rp = it.riskPlan;
  if (!es || !rp) return "—";
  if (!es.canGenerateOrderText) {
    return `🔒 0 口（${es.blockOrderReason || "契約未驗證"}）`;
  }
  const baseLine = `交易契約：**${es.tradeContractName}** [\`${es.tradeContractCode}\`]（${es.multiplierLabel}）｜本次建議 **${es.actionContracts} ${es.unitText}**`;
  if (es.actionContracts === 0 && it.activeCount === 0) {
    return `${baseLine}（空手觀望；風險上限參考 ${es.riskCapContracts} ${es.unitText}）`;
  }
  if (es.riskCapContracts <= 0) {
    return `🔒 本次 0 口（單口風險超過預算 NT$${(rp.riskBudgetNtd || 0).toLocaleString()}，且無掛牌小型股期替代）`;
  }
  const singleRisk = es.isUsingMiniAlternative
    ? rp.miniEstimate?.riskPerContractNtd
    : rp.riskPerContractNtd;
  return `${baseLine}（單口估值 NT$${(singleRisk || 0).toLocaleString()} / 預算 NT$${(rp.riskBudgetNtd || 0).toLocaleString()}）`;
}

export function buildBBFlipPayload(items, clockIso, strategyName, heading = "🚨 【布林遲滯通道翻轉】次交易日開盤執行") {
  const embeds = items.slice(0, 8).map((it) => {
    const isBuy = it.verdict === "NEW_BUY" || it.verdict === "ADD_BUY";
    const liqTag = it.liquidityWarn ? ` ⚠️價差${it.spreadPct ?? "—"}%/低量` : "";
    const dupTag = it.sameUnderlyingGroup ? ` ⚠️同標的${it.sameUnderlyingGroup.stockId}重覆` : "";
    return {
      title: `${isBuy ? "🟢 進多／加碼" : "🔴 減碼／清倉"}｜${it.name} (${it.cid}${it.stockId ? `/${it.stockId}` : ""})${liqTag}${dupTag}`,
      url: BB_RADAR_URL,
      color: isBuy ? 0x0e7a53 : 0xc83232,
      fields: [
        { name: "行情來源／現價", value: `\`${it.executionSpec?.quoteSourceCode || it.contractCode}\` **${fmt(it.lastPrice)}** (${fmtPct(it.diffRate)})`, inline: true },
        { name: "目標倉位強度", value: `**${it.activeCount}/${it.totalHorizons}** (${fmtLights(it)})`, inline: true },
        { name: "次日開盤動作", value: it.actionLabel, inline: false },
        {
          name: "進場線 (+1σ) ／ 退場防線 (-1σ)",
          value: `進 \`${fmt(it.nearestEntryBand)}\` ／ 退 \`${fmt(it.nearestExitBand)}\`（緩衝 ${it.exitBufferPct != null ? `${it.exitBufferPct}%` : "—"}）`,
          inline: false,
        },
        { name: "契約乘數與風控口數", value: fmtSizing(it), inline: false },
      ],
      footer: { text: `${strategyName} · ${clockIso}` },
    };
  });

  const lines = [`<b>${escapeHtml(heading)}</b>`, `🕒 <code>${escapeHtml(clockIso)}</code>`, ""];
  for (const it of items.slice(0, 10)) {
    const isBuy = it.verdict === "NEW_BUY" || it.verdict === "ADD_BUY";
    const es = it.executionSpec;
    lines.push(
      `${isBuy ? "🟢" : "🔴"} <b>${escapeHtml(it.name)}</b> (行情 <code>${escapeHtml(es?.quoteSourceCode || it.cid)}</code>) 價 <code>${fmt(it.lastPrice)}</code> (${fmtPct(it.diffRate)})`
    );
    lines.push(`  動作：${escapeHtml(it.actionLabel)}｜本次建議：<b>${es?.actionContracts ?? 0} ${escapeHtml(es?.unitText || "口")}</b>（${escapeHtml(es?.multiplierLabel || "—")}）`);
    lines.push(`  退場防線：<code>${fmt(it.nearestExitBand)}</code>｜進場線：<code>${fmt(it.nearestEntryBand)}</code>`);
    lines.push("");
  }
  lines.push(`🔗 <a href="${BB_RADAR_URL}">開啟布林遲滯即時雷達網頁</a>`);

  return {
    discordContent: `**${heading}**（共 ${items.length} 檔觸發通道翻轉）`,
    discordEmbeds: embeds,
    telegramHtml: lines.join("\n"),
  };
}

export function buildBBSummaryPayload(
  coreScan,
  dynamicFlips = [],
  heading = "📊 【布林遲滯通道實戰日報】個股期貨 ＋ 台指期"
) {
  const items = coreScan.items || [];
  const buys = items.filter((i) => i.verdict === "NEW_BUY" || i.verdict === "ADD_BUY");
  const exits = items.filter((i) => i.verdict === "FULL_EXIT" || i.verdict === "TRIM_EXIT");
  const holds = items.filter((i) => i.verdict === "HOLD_LONG");
  const watches = items.filter((i) => i.verdict === "WATCH_NEAR_BUY");
  const tx = items.find((i) => i.cid === "TX");
  const dupGroups = coreScan.duplicateUnderlyingGroups || [];

  const fmtList = (arr, limit = 8) =>
    arr
      .slice(0, limit)
      .map(
        (it) =>
          `• **${it.name} (${it.cid})** \`${fmt(it.lastPrice)}\` (${fmtPct(it.diffRate)})｜**${it.activeCount}/${it.totalHorizons}** (${fmtLights(it)})｜${
            it.nearestExitBand != null ? `退場防線 \`${fmt(it.nearestExitBand)}\` (緩衝 ${it.exitBufferPct ?? "—"}%)` : `進場線 \`${fmt(it.nearestEntryBand)}\``
          }`
      )
      .join("\n");

  const fields = [];
  if (dupGroups.length > 0) {
    fields.push({
      name: "⚠️ 同標的重覆契約風險提醒",
      value: dupGroups.map((g) => `• ${g.warning}`).join("\n"),
      inline: false,
    });
  }
  if (buys.length > 0) {
    fields.push({ name: `🟢 核心池今日新進場／加碼 (${buys.length} 檔 · 次日開盤執行)`, value: fmtList(buys), inline: false });
  }
  if (exits.length > 0) {
    fields.push({ name: `🔴 核心池今日觸發減碼／清倉 (${exits.length} 檔 · 次日開盤執行)`, value: fmtList(exits), inline: false });
  }
  if (dynamicFlips.length > 0) {
    fields.push({
      name: `⚡ 熱門前 25 大股期今日翻轉 (${dynamicFlips.length} 檔)`,
      value: dynamicFlips
        .slice(0, 6)
        .map(
          (it) =>
            `• ${it.verdict === "NEW_BUY" || it.verdict === "ADD_BUY" ? "🟢" : "🔴"} **${it.name} (${it.cid})** \`${fmt(it.lastPrice)}\` → ${it.actionLabel}`
        )
        .join("\n"),
      inline: false,
    });
  }
  fields.push({
    name: `🔵 核心池多頭續抱清單 (${holds.length} 檔)`,
    value: holds.length > 0 ? fmtList(holds, 10) : "目前無多頭持倉，維持空手避險。",
    inline: false,
  });
  if (watches.length > 0) {
    fields.push({
      name: `🟡 空手蓄勢觀察（距 +1σ ≤ 2.2% · ${watches.length} 檔）`,
      value: fmtList(watches, 6),
      inline: false,
    });
  }
  if (tx) {
    fields.push({
      name: "🧭 大盤風向：台指期 (TX/TMF)",
      value: `現價 \`${fmt(tx.lastPrice)}\` (${fmtPct(tx.diffRate)})｜狀態 **${tx.activeCount}/${tx.totalHorizons}** (${fmtLights(tx)})｜${
        tx.nearestExitBand != null ? `退場防線 \`${fmt(tx.nearestExitBand)}\`` : `轉強進場線 \`${fmt(tx.nearestEntryBand)}\``
      }`,
      inline: false,
    });
  }

  const hasAction = buys.length + exits.length + dynamicFlips.length > 0;
  const embedColor = buys.length > 0 ? 0x0e7a53 : exits.length > 0 ? 0xc83232 : 0x1d4ed8;

  const embeds = [
    {
      title: heading,
      url: BB_RADAR_URL,
      description: `資料日 **${items[0]?.lastDate || "—"}**｜策略：**${coreScan.strategyMeta?.name}**\n核心 15 檔＋台指統計：進場 **${buys.length}** · 出場 **${exits.length}** · 續抱 **${holds.length}** · 蓄勢 **${watches.length}** · 空手 **${coreScan.counts?.flat ?? 0}**`,
      color: embedColor,
      fields,
      footer: { text: `點標題開啟即時互動網頁 · ${coreScan.scannedAt}` },
    },
  ];

  const tgLines = [
    `<b>${escapeHtml(heading)}</b>`,
    `📅 資料日 <code>${escapeHtml(items[0]?.lastDate || "—")}</code>｜<code>${escapeHtml(coreScan.strategyMeta?.name)}</code>`,
    `進場 <b>${buys.length}</b> · 出場 <b>${exits.length}</b> · 續抱 <b>${holds.length}</b> · 空手 <b>${coreScan.counts?.flat ?? 0}</b>`,
    "",
  ];
  for (const it of [...buys, ...exits, ...dynamicFlips].slice(0, 8)) {
    tgLines.push(`• <b>${escapeHtml(it.name)} (${escapeHtml(it.cid)})</b> <code>${fmt(it.lastPrice)}</code> → ${escapeHtml(it.actionLabel)}`);
  }
  if (holds.length > 0) {
    tgLines.push("", "<b>🔵 續抱中：</b>");
    for (const it of holds.slice(0, 8)) {
      tgLines.push(`• ${escapeHtml(it.name)}(${escapeHtml(it.cid)}) ${it.activeCount}/${it.totalHorizons} 退場線 <code>${fmt(it.nearestExitBand)}</code>`);
    }
  }
  tgLines.push("", `🔗 <a href="${BB_RADAR_URL}">開啟布林遲滯實戰雷達網頁</a>`);

  return {
    discordContent: hasAction
      ? `**${heading}**（今日有 **${buys.length + exits.length + dynamicFlips.length}** 筆通道翻轉訊號，請查看明日開盤動作）`
      : `**${heading}**（今日核心池無新翻轉，目前續抱 ${holds.length} 檔）`,
    discordEmbeds: embeds,
    telegramHtml: tgLines.join("\n"),
  };
}
