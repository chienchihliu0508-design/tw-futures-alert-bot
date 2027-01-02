import { escapeHtml } from "./notify.mjs"

const SSF_URL = "https://tw-ssf-scanner.netlify.app"
const MXF_URL = "https://tw-mxf-scanner.netlify.app"

function fmt(v) {
  return v == null || !Number.isFinite(v) ? "—" : String(v)
}

function fmtSignPct(v) {
  return v == null || !Number.isFinite(v) ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`
}

function tagForSSF(it) {
  const tags = []
  if (it.isCustom) tags.push("自選")
  if (it.officialRegistryVerified === false || it.registryVerified === false) {
    tags.push("⚠️乘數未驗證")
  }
  if (it.riskPlan?.riskLocked) {
    tags.push("🔒0口鎖定")
  }
  if (it.liquidityWarn) tags.push(`⚠️價差${it.spreadPct ?? "—"}%/低量`)
  return tags.length ? ` [${tags.join(" · ")}]` : ""
}

function fmtRiskLine(rp) {
  if (!rp) return "—"
  if (rp.riskLocked) {
    const costPart = rp.riskPerContractNtd != null ? `單口風險 NT$${rp.riskPerContractNtd.toLocaleString()}｜` : ""
    return `🔒 ${costPart}${rp.lockReason || "鎖定 0 口"}`
  }
  return `單口含費稅滑價 **NT$${rp.riskPerContractNtd.toLocaleString()}** (費${rp.roundtripFeeNtd}/稅${rp.roundtripTaxNtd}/滑${rp.estSlippageNtd})｜預算 NT$${rp.riskBudgetNtd.toLocaleString()} → 可下 **${rp.maxContracts} 口**`
}

export function buildTestPayload(clockIso, configSummary) {
  const embeds = [
    {
      title: "✅ 台股期貨雙站推播機器人 — 連線測試成功",
      description:
        "GitHub Actions 雲端自動排程已就緒！**個股期貨日 K** 與 **小台指 15 分 K** 皆會於盤中每 15 分鐘自動掃描，並於 **13:15 尾盤確認**推播彙整。",
      url: SSF_URL,
      color: 0x2563eb,
      fields: [
        { name: "推播時段（台北時間）", value: "日盤 08:55–13:35 每 15m ＋ **13:15 尾盤確認**\n小台指夜盤 15:00–05:00 每 15m（可開關）", inline: false },
        { name: "目前監控設定", value: configSummary, inline: false },
        { name: "測試時間", value: clockIso, inline: true },
      ],
      footer: { text: "tw-futures-alert-bot · GitHub Actions 免費雲端推播" },
    },
  ]

  const telegramHtml = [
    `<b>✅ 台股期貨雙站推播機器人 — 連線測試成功</b>`,
    `盤中每 <b>15 分鐘</b>自動掃描 ＋ 每日 <b>13:15 尾盤確認</b>。`,
    `⚙️ ${escapeHtml(configSummary)}`,
    `🕒 <code>${escapeHtml(clockIso)}</code>`,
    `🔗 <a href="${SSF_URL}">個股期貨日K掃描站</a> ｜ <a href="${MXF_URL}">小台指 15m 掃描站</a>`,
  ].join("\n")

  return { discordEmbeds: embeds, telegramHtml }
}

export function buildSSFBreakoutPayload(items, clockIso, presetName, heading = "🚨 【盤中即時起爆】個股期貨日 K") {
  const embeds = items.slice(0, 8).map((it) => {
    const isLong = it.verdict === "LONG_SIGNAL"
    const tp = it.tradePlan || {}
    const ind = it.indicators || {}
    return {
      title: `${isLong ? "🟢 做多起爆 (5/5)" : "🔴 做空起爆 (5/5)"}｜${it.name} (${it.cid}${it.stockId ? `/${it.stockId}` : ""})${tagForSSF(it)}`,
      url: SSF_URL,
      color: isLong ? 0x0f7b4b : 0xc0262d,
      fields: [
        { name: "最新價／漲跌幅", value: `**${fmt(it.lastPrice)}** (${fmtSignPct(it.diffRate)})`, inline: true },
        { name: "當日量／20日均量", value: `${(it.volume ?? 0).toLocaleString()} / ${(it.avgVol20 ?? 0).toLocaleString()} 口`, inline: true },
        { name: "壓縮比／量能比", value: `${fmt(ind.compRatio)}×ATR ｜ ${fmt(ind.volRatio)}×量`, inline: true },
        { name: "進場參考 → 初始停損", value: `${fmt(tp.entryPrice)} → **${fmt(tp.stopPrice)}** (${fmt(tp.stopPct)}%)`, inline: true },
        { name: "保本 (+1.5R)／目標 (+3R)", value: `${fmt(tp.beTriggerPrice)} ／ **${fmt(tp.target3RPrice)}**`, inline: true },
        { name: "委買賣價差", value: it.spreadPct != null ? `${it.spreadPct}%${it.liquidityWarn ? " ⚠️注意滑價" : " (流動性佳)"}` : "—", inline: true },
        { name: "風控口數試算（含費稅滑價）", value: fmtRiskLine(it.riskPlan), inline: false },
      ],
      footer: { text: `${presetName} · ${clockIso}` },
    }
  })

  const lines = [`<b>${escapeHtml(heading)}</b>`, `🕒 <code>${escapeHtml(clockIso)}</code>`, ""]
  for (const it of items.slice(0, 10)) {
    const isLong = it.verdict === "LONG_SIGNAL"
    const tp = it.tradePlan || {}
    const ind = it.indicators || {}
    lines.push(
      `${isLong ? "🟢 <b>做多起爆</b>" : "🔴 <b>做空起爆</b>"} <b>${escapeHtml(it.name)}</b> (<code>${escapeHtml(it.cid)}${it.stockId ? `/${it.stockId}` : ""}</code>)${escapeHtml(tagForSSF(it))}`
    )
    lines.push(
      `  價 <code>${fmt(it.lastPrice)}</code> (${fmtSignPct(it.diffRate)})｜量 <code>${(it.volume ?? 0).toLocaleString()}</code>口｜${fmt(ind.volRatio)}×均量`
    )
    lines.push(
      `  進 <code>${fmt(tp.entryPrice)}</code>｜損 <code>${fmt(tp.stopPrice)}</code> (-${fmt(tp.stopPct)}%)｜3R <code>${fmt(tp.target3RPrice)}</code>`
    )
    if (it.riskPlan) {
      const rp = it.riskPlan
      lines.push(
        rp.riskLocked
          ? `  🔒 ${escapeHtml(rp.lockReason || "風控鎖定 0 口")}`
          : `  🛡️ 單口風險 NT$${rp.riskPerContractNtd.toLocaleString()} (含費${rp.roundtripFeeNtd}/稅${rp.roundtripTaxNtd}/滑${rp.estSlippageNtd}) → 可下 <b>${rp.maxContracts}</b> 口`
      )
    }
    if (it.liquidityWarn) lines.push(`  ⚠️ 流動性警示：價差 ${it.spreadPct ?? "—"}% / 20日均量 ${it.avgVol20 ?? "—"} 口`)
    lines.push("")
  }
  lines.push(`🔗 <a href="${SSF_URL}">開啟個股期貨日K掃描站</a>`)

  return {
    discordContent: `**${heading}**（共 ${items.length} 檔觸發 5/5 閘門）`,
    discordEmbeds: embeds,
    telegramHtml: lines.join("\n"),
  }
}

export function buildSSFWatchPayload(items, clockIso, presetName) {
  const desc = items
    .slice(0, 8)
    .map((it) => {
      const ind = it.indicators || {}
      const isBull = (it.lastPrice ?? 0) >= (ind.ema50 ?? 0)
      return `• **${it.name} (${it.cid}${it.stockId ? `/${it.stockId}` : ""})**${tagForSSF(it)}：價 \`${fmt(it.lastPrice)}\`｜${fmt(ind.compRatio)}×ATR｜${isBull ? "偏多看破" : "偏空看跌"} \`${fmt(isBull ? ind.hh6 : ind.ll6)}\``
    })
    .join("\n")

  const embeds = [
    {
      title: `🟡 【個股期貨蓄勢壓縮】新增 ${items.length} 檔進入低熵凝聚區`,
      description: desc,
      url: SSF_URL,
      color: 0xb45309,
      footer: { text: `${presetName} · ${clockIso} · 留意 13:15 尾盤確認` },
    },
  ]

  const tgLines = [
    `<b>🟡 【個股期貨蓄勢壓縮】新增 ${items.length} 檔</b>`,
    `🕒 <code>${escapeHtml(clockIso)}</code>`,
    "",
    ...items.slice(0, 10).map((it) => {
      const ind = it.indicators || {}
      const isBull = (it.lastPrice ?? 0) >= (ind.ema50 ?? 0)
      return `• <b>${escapeHtml(it.name)}</b> (<code>${escapeHtml(it.cid)}${it.stockId ? `/${escapeHtml(it.stockId)}` : ""}</code>)${escapeHtml(tagForSSF(it))}：價 <code>${fmt(it.lastPrice)}</code>｜${isBull ? "看站上" : "看跌破"} <code>${fmt(isBull ? ind.hh6 : ind.ll6)}</code>`
    }),
    "",
    `🔗 <a href="${SSF_URL}">開啟個股期貨日K掃描站</a>`,
  ]
  return { discordEmbeds: embeds, telegramHtml: tgLines.join("\n") }
}

export function buildSSFCloseSummaryPayload(scanData, titlePrefix = "🔔 【13:15 尾盤確認】個股期貨日 K 波段掃描") {
  const items = scanData.items || []
  const triggered = items.filter((i) => i.verdict === "LONG_SIGNAL" || i.verdict === "SHORT_SIGNAL")
  const actionable = triggered.filter((i) => !i.riskPlan?.riskLocked && i.officialRegistryVerified !== false && i.registryVerified !== false)
  const locked = triggered.filter((i) => !actionable.includes(i))
  const watches = items.filter((i) => i.verdict === "COMPRESSED_WATCH")
  const clockIso = scanData.scannedAt || ""
  const modeLabel = scanData.mode === "core" ? "核心 15 檔" : "動態前 25 大"

  const embeds = []
  if (actionable.length > 0) {
    embeds.push(...buildSSFBreakoutPayload(actionable, clockIso, scanData.preset?.name || "V4", titlePrefix).discordEmbeds.slice(0, 7))
  }

  const watchSummary =
    watches.length > 0
      ? watches
          .slice(0, 6)
          .map((it) => {
            const ind = it.indicators || {}
            const isBull = (it.lastPrice ?? 0) >= (ind.ema50 ?? 0)
            return `• **${it.name} (${it.cid})**${tagForSSF(it)} 價 \`${fmt(it.lastPrice)}\`｜${isBull ? "看破" : "看跌"} \`${fmt(isBull ? ind.hh6 : ind.ll6)}\``
          })
          .join("\n")
      : "今日無波動壓縮觀察標的。"

  const fields = [
    { name: "掃描統計", value: `共 ${scanData.counts?.total ?? items.length} 檔（${modeLabel}＋自選 ${scanData.counts?.customCount ?? 0} 檔）`, inline: true },
    { name: "訊號結果", value: `可執行起爆 **${actionable.length}** 檔｜風控鎖定(0口) **${locked.length}** 檔｜蓄勢 **${watches.length}** 檔`, inline: true },
  ]
  if (locked.length > 0) {
    fields.push({
      name: "🔒 風控鎖定（0 口不執行）",
      value: locked
        .slice(0, 6)
        .map((it) => `• **${it.name} (${it.cid})**：${it.riskPlan?.lockReason || "乘數未驗證或超過單筆風險預算"}`)
        .join("\n"),
      inline: false,
    })
  }
  fields.push({ name: "波動壓縮觀察清單 (Top 6)", value: watchSummary, inline: false })

  embeds.push({
    title: triggered.length > 0 ? `📋 ${titlePrefix} — 彙整摘要` : `${titlePrefix} — 今日無起爆訊號（維持空手）`,
    url: SSF_URL,
    color: actionable.length > 0 ? 0x1e3a8a : locked.length > 0 ? 0xb45309 : 0x475569,
    fields,
    footer: { text: `建議於 13:20–13:44 確認量價與買賣價差後執行 · ${clockIso}` },
  })

  const tgLines = [
    `<b>${escapeHtml(titlePrefix)}</b>`,
    `🕒 <code>${escapeHtml(clockIso)}</code>｜${modeLabel}（共 ${scanData.counts?.total ?? items.length} 檔）`,
    `📊 可執行起爆 <b>${actionable.length}</b> 檔｜風控鎖定(0口) <b>${locked.length}</b> 檔｜蓄勢 <b>${watches.length}</b> 檔`,
    "",
  ]
  if (actionable.length > 0) {
    tgLines.push("<b>🚀 可執行起爆清單（5/5 閘門＋風控通過）：</b>")
    for (const it of actionable.slice(0, 8)) {
      const tp = it.tradePlan || {}
      const rpTxt = it.riskPlan ? `｜可下 ${it.riskPlan.maxContracts} 口` : ""
      tgLines.push(
        `${it.verdict === "LONG_SIGNAL" ? "🟢多" : "🔴空"} <b>${escapeHtml(it.name)}</b>(<code>${escapeHtml(it.cid)}</code>)${escapeHtml(tagForSSF(it))} 價 <code>${fmt(it.lastPrice)}</code>｜損 <code>${fmt(tp.stopPrice)}</code>｜3R <code>${fmt(tp.target3RPrice)}</code>${rpTxt}`
      )
    }
    tgLines.push("")
  } else if (locked.length === 0) {
    tgLines.push("✅ 今日尾盤無 5/5 起爆訊號，嚴守紀律維持空手觀望。\n")
  }
  if (locked.length > 0) {
    tgLines.push("<b>🔒 風控鎖定 (0 口，不建議執行)：</b>")
    for (const it of locked.slice(0, 6)) {
      tgLines.push(`• <b>${escapeHtml(it.name)}</b>(<code>${escapeHtml(it.cid)}</code>) ${escapeHtml(it.riskPlan?.lockReason || "鎖定 0 口")}`)
    }
    tgLines.push("")
  }
  if (watches.length > 0) {
    tgLines.push("<b>🟡 蓄勢壓縮觀察：</b>")
    for (const it of watches.slice(0, 6)) {
      const ind = it.indicators || {}
      const isBull = (it.lastPrice ?? 0) >= (ind.ema50 ?? 0)
      tgLines.push(
        `• <b>${escapeHtml(it.name)}</b>(<code>${escapeHtml(it.cid)}</code>) 價 <code>${fmt(it.lastPrice)}</code>｜${isBull ? "看站上" : "看跌破"} <code>${fmt(isBull ? ind.hh6 : ind.ll6)}</code>`
      )
    }
    tgLines.push("")
  }
  tgLines.push(`🔗 <a href="${SSF_URL}">開啟個股期貨日K掃描站</a>`)

  return { discordEmbeds: embeds.slice(0, 10), telegramHtml: tgLines.join("\n") }
}

export function buildMXFSignalPayload(data, heading = "🚨 【15m 起爆訊號】小台指 V4") {
  const scan = data.scan || {}
  const tp = scan.tradePlan || {}
  const ind = scan.latestIndicators || {}
  const rp = scan.riskPlan || data.riskPlan || null
  const isLong = scan.verdict === "LONG_SIGNAL"
  const dirLabel = isLong ? "🟢 做多起爆 (LONG 6/6)" : "🔴 做空起爆 (SHORT 6/6)"
  const mktName = data.market?.displayName || "小台指 MXF"

  const fields = [
    { name: "K 棒時間", value: scan.latestBar?.label || data.scannedAt, inline: true },
    { name: "最新價 / EMA50", value: `**${fmt(data.liveQuote?.lastPrice)}** / ${fmt(ind.ema50)}`, inline: true },
    { name: "壓縮比 / 量能比", value: `${fmt(ind.compRatio)}×ATR ｜ ${fmt(ind.volRatio)}×量`, inline: true },
    { name: "進場參考 → 初始停損", value: `${fmt(tp.entryPrice)} → **${fmt(tp.stopPrice)}** (${fmt(tp.stopDist)} 點)`, inline: true },
    { name: "保本 (+1.5R) / 目標 (+3R)", value: `${fmt(tp.beTriggerPrice)} / **${fmt(tp.target3RPrice)}**`, inline: true },
    { name: "吊燈移動停利 / EMA13", value: `${fmt(tp.chandelierPrice)} / ${fmt(tp.ema13Exit)}`, inline: true },
  ]
  if (rp) {
    fields.push({ name: "風控口數試算（含費稅滑價）", value: fmtRiskLine(rp), inline: false })
  }

  const embeds = [
    {
      title: `${dirLabel}｜${mktName}`,
      description: scan.verdictDetail || "",
      url: MXF_URL,
      color: isLong ? 0x0f7b4b : 0xc0262d,
      fields,
      footer: { text: `${data.preset?.name || "V4"} · ${data.scannedAt}` },
    },
  ]

  const telegramHtmlLines = [
    `<b>${escapeHtml(heading)}</b>`,
    `${isLong ? "🟢 <b>做多起爆 (6/6)</b>" : "🔴 <b>做空起爆 (6/6)</b>"}｜<b>${escapeHtml(mktName)}</b>`,
    `🕒 K棒：<code>${escapeHtml(scan.latestBar?.label || data.scannedAt)}</code>`,
    `💰 最新價 <code>${fmt(data.liveQuote?.lastPrice)}</code>｜EMA50 <code>${fmt(ind.ema50)}</code>`,
    `🎯 進 <code>${fmt(tp.entryPrice)}</code>｜損 <code>${fmt(tp.stopPrice)}</code> (<code>${fmt(tp.stopDist)}</code>點)｜3R <code>${fmt(tp.target3RPrice)}</code>`,
    `🛡️ 保本 <code>${fmt(tp.beTriggerPrice)}</code>｜吊燈 <code>${fmt(tp.chandelierPrice)}</code>`,
  ]
  if (rp) {
    telegramHtmlLines.push(
      rp.riskLocked
        ? `🔒 ${escapeHtml(rp.lockReason || "鎖定 0 口")}`
        : `📊 單口風險 NT$${rp.riskPerContractNtd.toLocaleString()} (含費${rp.roundtripFeeNtd}/稅${rp.roundtripTaxNtd}/滑${rp.estSlippageNtd}) → 可下 <b>${rp.maxContracts}</b> 口`
    )
  }
  telegramHtmlLines.push(`🔗 <a href="${MXF_URL}">開啟小台指 15m 掃描站</a>`)

  return { discordContent: `**${heading}** — ${dirLabel}`, discordEmbeds: embeds, telegramHtml: telegramHtmlLines.join("\n") }
}

export function buildMXFWatchPayload(data) {
  const scan = data.scan || {}
  const ind = scan.latestIndicators || {}
  const brief = data.dailyBrief || {}
  const mktName = data.market?.displayName || "小台指 MXF"

  const embeds = [
    {
      title: `🟡 【15m 波動壓縮蓄勢】${mktName}`,
      description: brief.summaryNote || scan.verdictDetail || "",
      url: MXF_URL,
      color: 0xb45309,
      fields: [
        { name: "現價 / 趨勢方向", value: `**${fmt(data.liveQuote?.lastPrice)}** (${brief.trendBias || "—"})`, inline: true },
        { name: "6K 壓縮箱體", value: `箱底 \`${fmt(ind.ll6)}\` ～ 箱頂 \`${fmt(ind.hh6)}\``, inline: true },
        { name: "壓縮比 / ATR14", value: `${fmt(ind.compRatio)}×ATR ｜ ATR ${fmt(ind.atr14)} < MA40 ${fmt(ind.atrSma40)}`, inline: false },
      ],
      footer: { text: `${data.preset?.name || "V4"} · ${data.scannedAt}` },
    },
  ]

  const telegramHtml = [
    `<b>🟡 【15m 波動壓縮蓄勢】${escapeHtml(mktName)}</b>`,
    `🕒 <code>${escapeHtml(data.scannedAt)}</code>`,
    `💰 現價 <code>${fmt(data.liveQuote?.lastPrice)}</code>｜${escapeHtml(brief.trendBias || "")}`,
    `📦 6K 箱體：<code>${fmt(ind.ll6)}</code> ～ <code>${fmt(ind.hh6)}</code>（${fmt(ind.compRatio)}×ATR）`,
    `👀 ${escapeHtml(brief.summaryNote || "")}`,
    `🔗 <a href="${MXF_URL}">開啟小台指 15m 掃描站</a>`,
  ].join("\n")

  return { discordEmbeds: embeds, telegramHtml }
}

export function buildMXFSummaryPayload(data, titlePrefix = "🔔 【13:15 尾盤確認】小台指 15 分 K 盤面摘要") {
  const scan = data.scan || {}
  const ind = scan.latestIndicators || {}
  const brief = data.dailyBrief || {}
  const tp = scan.tradePlan || {}
  const rp = scan.riskPlan || data.riskPlan || null
  const mktName = data.market?.displayName || "小台指 MXF"
  const isTriggered = scan.verdict === "LONG_SIGNAL" || scan.verdict === "SHORT_SIGNAL"

  const color =
    scan.verdict === "LONG_SIGNAL"
      ? 0x0f7b4b
      : scan.verdict === "SHORT_SIGNAL"
        ? 0xc0262d
        : scan.verdict === "COMPRESSED_WATCH"
          ? 0xb45309
          : 0x1e3a8a

  const fields = [
    { name: "即時報價 / 趨勢", value: `**${fmt(data.liveQuote?.lastPrice)}** (${brief.trendBias || "—"})`, inline: true },
    { name: "當前裁決", value: `**${scan.verdictTitle || "—"}** (${scan.passedCount ?? 0}/${scan.totalGates ?? 6})`, inline: true },
    { name: "6K 箱體邊界", value: `箱底 \`${fmt(ind.ll6)}\` ～ 箱頂 \`${fmt(ind.hh6)}\``, inline: true },
    { name: "波動環境", value: `${brief.volRegime || "—"} (ATR ${fmt(ind.atr14)} / MA40 ${fmt(ind.atrSma40)})`, inline: false },
  ]
  if (isTriggered) {
    fields.push({
      name: "交易計畫 (0.5R 動態停損)",
      value: `進 \`${fmt(tp.entryPrice)}\` → 損 \`${fmt(tp.stopPrice)}\` (${fmt(tp.stopDist)}點) → 3R \`${fmt(tp.target3RPrice)}\``,
      inline: false,
    })
  }
  if (rp) {
    fields.push({
      name: "風控口數試算（含費稅滑價）",
      value: fmtRiskLine(rp),
      inline: false,
    })
  }

  const embeds = [
    {
      title: `${titlePrefix}｜${mktName}`,
      description: brief.summaryNote || scan.verdictDetail || "",
      url: MXF_URL,
      color,
      fields,
      footer: { text: `${data.preset?.name || "V4"} · ${data.scannedAt}` },
    },
  ]

  const tgLines = [
    `<b>${escapeHtml(titlePrefix)}</b>`,
    `📌 <b>${escapeHtml(mktName)}</b>｜<code>${escapeHtml(data.scannedAt)}</code>`,
    `📊 裁決：<b>${escapeHtml(scan.verdictTitle || "—")}</b> (${scan.passedCount ?? 0}/${scan.totalGates ?? 6})`,
    `💰 現價 <code>${fmt(data.liveQuote?.lastPrice)}</code>｜${escapeHtml(brief.trendBias || "")}`,
    `📦 6K 箱體：<code>${fmt(ind.ll6)}</code> ～ <code>${fmt(ind.hh6)}</code>｜${escapeHtml(brief.volRegime || "")}`,
  ]
  if (isTriggered) {
    tgLines.push(
      `🎯 進 <code>${fmt(tp.entryPrice)}</code>｜損 <code>${fmt(tp.stopPrice)}</code> (<code>${fmt(tp.stopDist)}</code>點)｜3R <code>${fmt(tp.target3RPrice)}</code>`
    )
  }
  if (rp) {
    tgLines.push(
      rp.riskLocked
        ? `🔒 ${escapeHtml(rp.lockReason || "鎖定 0 口")}`
        : `🛡️ 單口風險 NT$${rp.riskPerContractNtd.toLocaleString()} → 可下 <b>${rp.maxContracts}</b> 口`
    )
  }
  tgLines.push(`📝 ${escapeHtml(brief.summaryNote || "")}`)
  tgLines.push(`🔗 <a href="${MXF_URL}">開啟小台指 15m 掃描站</a>`)

  return { discordEmbeds: embeds, telegramHtml: tgLines.join("\n") }
}

function fmtDivRiskLine(rp) {
  if (!rp) return "—"
  if (rp.riskLocked || Number(rp.maxContracts) <= 0) {
    const costPart = rp.riskPerContractNtd != null ? `單口風險 NT$${rp.riskPerContractNtd.toLocaleString()}｜` : ""
    return `🔒 ${costPart}${rp.lockReason || "鎖定 0 口"}`
  }
  const capNote =
    rp.capBinding === "notional"
      ? `（受名目上限 ${Math.round(rp.maxNotionalPct * 100)}% 約束）`
      : rp.capBinding === "margin"
        ? `（受保證金上限 ${Math.round(rp.maxMarginPct * 100)}% 約束）`
        : ""
  return (
    `本金 NT$${rp.capitalNtd.toLocaleString()} × ${(rp.riskPct * 100).toFixed(2)}% = 預算 NT$${rp.riskBudgetNtd.toLocaleString()}\n` +
    `單口含費稅滑價(${rp.rtPts}pt) **NT$${rp.riskPerContractNtd.toLocaleString()}** → 建議下單 **+${rp.maxContracts} 口**${capNote}\n` +
    `預估保證金 NT$${rp.estTotalMarginNtd.toLocaleString()} (${rp.estTotalMarginPct}%)｜名目佔比 ${rp.estTotalNotionalPct}%`
  )
}

export function buildDivSignalPayload(data, engineKey = "rsi60", heading = null) {
  const eng = data.engines?.[engineKey]
  if (!eng) return { discordEmbeds: [], telegramHtml: "" }
  const tp = eng.tradePlan || {}
  const rp = eng.riskPlan || null
  const ev = eng.signalEvent || null
  const mktName = data.market?.displayName || "微型臺指期 TMF"
  const isRsi = engineKey === "rsi60"

  const defaultHeading = isRsi
    ? "🚨 【60m RSI 底背離做多】Immediate 2R（微台子倉）"
    : "🚨 【30m OBV 頸線突破做多】Neckline BOS Trail（微台子倉）"
  const useHeading = heading || defaultHeading

  const pivotLine = ev
    ? isRsi
      ? `低點1 \`${ev.p1Bar?.label}\` 價 **${fmt(ev.p1Low)}** (RSI ${fmt(ev.p1Ind)})\n低點2 \`${ev.p2Bar?.label}\` 新低 **${fmt(ev.p2Low)}** (RSI ${fmt(ev.p2Ind)} ↑)`
      : `低點1 \`${ev.p1Bar?.label}\` 價 **${fmt(ev.p1Low)}** → 低點2 \`${ev.p2Bar?.label}\` 新低 **${fmt(ev.p2Low)}**（OBV 墊高）｜頸線 **${fmt(ev.neckline)}**`
    : "—"

  const exitField = isRsi
    ? {
        name: "OCO 停利目標 (+2R) / 最長持有",
        value: `**${fmt(tp.target2RPrice)}**（固定 +2R OCO 限價賣單）\n最長持有 ${tp.maxHoldBars ?? 120} 根 60m K`,
        inline: true,
      }
    : {
        name: "移動停利規則 (+1R 啟動 2.5×ATR)",
        value: `達 +1R **${fmt(tp.trailActivate1R)}** 啟動移動停利\n回落 **2.5×ATR (${fmt(tp.trailAtrDist)} 點)** 出場`,
        inline: true,
      }

  const fields = [
    { name: "確認收盤 K 棒 / 盤別", value: `${eng.latestBar?.label || "—"} (${data.liveQuote?.activeSession || "—"})`, inline: true },
    { name: "即時參考價 / 漲跌", value: `**${fmt(data.liveQuote?.lastPrice)}** (${fmtSignPct(data.liveQuote?.diffRate)})`, inline: true },
    { name: "進場參考 → 停損 p0", value: `${fmt(tp.entryPrice)} → **${fmt(tp.stopPrice)}** (${fmt(tp.stopDist)} 點 / ${fmt(tp.stopPct)}%)`, inline: true },
    exitField,
    { name: "底背離雙樞紐結構驗證", value: pivotLine, inline: false },
    { name: `微台風控口數試算 (${data.market?.cid || "TMF"})`, value: fmtDivRiskLine(rp), inline: false },
  ]

  const embeds = [
    {
      title: `${eng.verdictTitle}｜${mktName}`,
      description: eng.verdictDetail || "",
      url: MXF_URL,
      color: 0x0f7b4b,
      fields,
      footer: { text: `${data.profileName || "背離量化子倉"} · ${data.scannedAt}` },
    },
  ]

  const tgLines = [
    `<b>${escapeHtml(useHeading)}</b>`,
    `📌 <b>${escapeHtml(mktName)}</b>｜收盤K <code>${escapeHtml(eng.latestBar?.label || "—")}</code>`,
    `💰 進 <code>${fmt(tp.entryPrice)}</code>｜損 p0 <code>${fmt(tp.stopPrice)}</code> (<code>${fmt(tp.stopDist)}</code>點 / ${fmt(tp.stopPct)}%)`,
    isRsi
      ? `🎯 OCO 停利 (+2R)：<code>${fmt(tp.target2RPrice)}</code>`
      : `🎯 +1R 啟動移動停利：<code>${fmt(tp.trailActivate1R)}</code>（回落 2.5×ATR = ${fmt(tp.trailAtrDist)} 點）`,
  ]
  if (ev) {
    tgLines.push(
      isRsi
        ? `📐 背離：${escapeHtml(ev.p1Bar?.label || "")} 低 ${fmt(ev.p1Low)} (RSI ${fmt(ev.p1Ind)}) → ${escapeHtml(ev.p2Bar?.label || "")} 新低 ${fmt(ev.p2Low)} (RSI ${fmt(ev.p2Ind)})`
        : `📐 背離：${escapeHtml(ev.p1Bar?.label || "")} 低 ${fmt(ev.p1Low)} → ${escapeHtml(ev.p2Bar?.label || "")} 新低 ${fmt(ev.p2Low)}｜突破頸線 ${fmt(ev.neckline)}`
    )
  }
  if (rp) {
    tgLines.push(
      rp.riskLocked || Number(rp.maxContracts) <= 0
        ? `🔒 ${escapeHtml(rp.lockReason || "鎖定 0 口")}`
        : `🛡️ 單口風險 NT$${rp.riskPerContractNtd.toLocaleString()} (含${rp.rtPts}pt) → 建議 <b>+${rp.maxContracts} 口</b>（保證金 ${rp.estTotalMarginPct}%）`
    )
  }

  return {
    discordContent: `**${useHeading}** — ${mktName}`,
    discordEmbeds: embeds,
    telegramHtml: tgLines.join("\n"),
  }
}

export function buildDivWatchPayload(data) {
  const obv = data.engines?.obv30
  if (!obv || obv.verdict !== "ARMED_BOS_WATCH") return { discordEmbeds: [], telegramHtml: "" }
  const tp = obv.tradePlan || {}
  const rp = obv.riskPlan || null
  const ev = obv.signalEvent || null
  const mktName = data.market?.displayName || "微型臺指期 TMF"

  const embeds = [
    {
      title: `🟡 【30m OBV 頸線待突破】${mktName}`,
      description: obv.verdictDetail || "",
      url: MXF_URL,
      color: 0xb45309,
      fields: [
        { name: "預掛 Stop-Buy 頸線價", value: `**${fmt(tp.necklinePrice)}**（現價 ${fmt(data.liveQuote?.lastPrice)}）`, inline: true },
        { name: "防守停損 p0 / 風險距離", value: `**${fmt(tp.stopPrice)}** (${fmt(tp.stopDist)} 點 / ${fmt(tp.stopPct)}%)`, inline: true },
        { name: "有效視窗 / 移動停利", value: `剩餘 **${tp.remainingBars ?? "—"}** 根 30m K\n+1R (${fmt(tp.trailActivate1R)}) 啟 2.5×ATR (${fmt(tp.trailAtrDist)}點)`, inline: true },
        {
          name: "底背離樞紐明細",
          value: ev ? `${ev.p1Bar?.label} 低 ${fmt(ev.p1Low)} → ${ev.p2Bar?.label} 新低 ${fmt(ev.p2Low)}（OBV 墊高）` : "—",
          inline: false,
        },
        { name: `預估突破口數 (${data.market?.cid || "TMF"})`, value: fmtDivRiskLine(rp), inline: false },
      ],
      footer: { text: `${data.profileName || "30m OBV BOS"} · ${data.scannedAt}` },
    },
  ]

  const telegramHtml = [
    `<b>🟡 【30m OBV 頸線待突破】${escapeHtml(mktName)}</b>`,
    `🕒 <code>${escapeHtml(data.scannedAt)}</code>`,
    `📌 Stop-Buy 頸線：<code>${fmt(tp.necklinePrice)}</code>（現價 <code>${fmt(data.liveQuote?.lastPrice)}</code>）`,
    `🛡️ 停損 p0：<code>${fmt(tp.stopPrice)}</code> (<code>${fmt(tp.stopDist)}</code>點)｜剩餘 ${tp.remainingBars ?? "—"} 根 30m K`,
    rp
      ? rp.riskLocked || Number(rp.maxContracts) <= 0
        ? `🔒 ${escapeHtml(rp.lockReason || "鎖定 0 口")}`
        : `📊 突破預估可下 <b>+${rp.maxContracts} 口</b>（單口風險 NT$${rp.riskPerContractNtd.toLocaleString()}）`
      : "",
  ]
    .filter(Boolean)
    .join("\n")

  return { discordEmbeds: embeds, telegramHtml }
}

export function buildDivSummaryPayload(data, titlePrefix = "📐 【背離子倉即時盤況】60m RSI + 30m OBV") {
  const mktName = data.market?.displayName || "微型臺指期 TMF"
  const rsi = data.engines?.rsi60
  const obv = data.engines?.obv30

  const hasLong = rsi?.verdict === "LONG_SIGNAL" || obv?.verdict === "LONG_BOS_SIGNAL"
  const hasWatch = obv?.verdict === "ARMED_BOS_WATCH" || rsi?.verdict === "RECENT_SETUP"
  const color = hasLong ? 0x0f7b4b : hasWatch ? 0xb45309 : 0x1e3a8a

  const fields = [
    {
      name: "標的與即時報價",
      value: `**${mktName}**\n現價 **${fmt(data.liveQuote?.lastPrice)}** (${fmtSignPct(data.liveQuote?.diffRate)})｜${data.liveQuote?.activeSession || "—"}`,
      inline: true,
    },
    {
      name: "K 棒暖機狀態（僅採已收盤 K）",
      value: `60m：已收盤 **${data.barsMeta?.closed60m ?? 0}** 根${data.barsMeta?.forming60m ? `（形成中 ${data.barsMeta.forming60m}）` : ""}\n30m：已收盤 **${data.barsMeta?.closed30m ?? 0}** 根${data.barsMeta?.forming30m ? `（形成中 ${data.barsMeta.forming30m}）` : ""}`,
      inline: true,
    },
  ]

  if (rsi) {
    const rLines = [
      `狀態：**${rsi.verdictTitle}**`,
      `最新收盤 \`${rsi.latestBar?.label || "—"}\`｜RSI(14) = **${fmt(rsi.indicators?.rsi14)}**｜ATR(14) = **${fmt(rsi.indicators?.atr14)}**`,
    ]
    if (rsi.tradePlan && rsi.signalEvent) {
      rLines.push(
        `計畫：進 \`${fmt(rsi.tradePlan.entryPrice)}\` → 損 p0 \`${fmt(rsi.tradePlan.stopPrice)}\` (${fmt(rsi.tradePlan.stopDist)}點) → **+2R \`${fmt(rsi.tradePlan.target2RPrice)}\`**`
      )
      if (rsi.riskPlan) {
        const canRecommendRsi =
          rsi.verdict === "LONG_SIGNAL" && !rsi.riskPlan.riskLocked && Number(rsi.riskPlan.maxContracts) > 0
        rLines.push(
          canRecommendRsi
            ? `風控：建議 **+${rsi.riskPlan.maxContracts} 口**（單口風險 NT$${rsi.riskPlan.riskPerContractNtd.toLocaleString()}｜預算 NT$${rsi.riskPlan.riskBudgetNtd.toLocaleString()}）`
            : rsi.verdict === "RECENT_SETUP"
              ? `風控：觀望不追價（0 口｜單口風險 NT$${rsi.riskPlan.riskPerContractNtd.toLocaleString()}｜預算 NT$${rsi.riskPlan.riskBudgetNtd.toLocaleString()}）`
              : `風控：🔒 ${rsi.riskPlan.lockReason || "風控鎖定 0 口"}`
        )
      }
    } else if (rsi.recentEvents?.length) {
      const last = rsi.recentEvents[0]
      rLines.push(`最近一次背離：\`${last.confirmTime}\`（${last.p1Low}/RSI ${last.p1Ind} → ${last.p2Low}/RSI ${last.p2Ind}）`)
    }
    fields.push({ name: "① 60m RSI(14) Immediate 2R（多單）", value: rLines.join("\n"), inline: false })
  }

  if (obv) {
    const oLines = [
      `狀態：**${obv.verdictTitle}**`,
      `最新收盤 \`${obv.latestBar?.label || "—"}\`｜ATR(14) = **${fmt(obv.indicators?.atr14)}**`,
    ]
    if (obv.tradePlan && obv.signalEvent) {
      oLines.push(
        `頸線突破價 \`${fmt(obv.tradePlan.necklinePrice)}\` → 損 p0 \`${fmt(obv.tradePlan.stopPrice)}\` (${fmt(obv.tradePlan.stopDist)}點) → +1R \`${fmt(obv.tradePlan.trailActivate1R)}\` 啟 2.5×ATR (${fmt(obv.tradePlan.trailAtrDist)}點)`
      )
      if (obv.riskPlan) {
        const canRecommendObv =
          (obv.verdict === "LONG_BOS_SIGNAL" || obv.verdict === "ARMED_BOS_WATCH") &&
          !obv.riskPlan.riskLocked &&
          Number(obv.riskPlan.maxContracts) > 0
        oLines.push(
          canRecommendObv
            ? `風控：建議 **+${obv.riskPlan.maxContracts} 口**（單口風險 NT$${obv.riskPlan.riskPerContractNtd.toLocaleString()}｜預算 NT$${obv.riskPlan.riskBudgetNtd.toLocaleString()}）`
            : `風控：🔒 ${obv.riskPlan.lockReason || "風控鎖定 0 口"}`
        )
      }
    } else if (obv.recentEvents?.length) {
      const last = obv.recentEvents[0]
      oLines.push(`最近一次背離：\`${last.confirmTime}\`（低點 ${last.p1Low} → ${last.p2Low}｜頸線 ${last.neckline}）`)
    }
    fields.push({ name: "② 30m OBV Neckline BOS Trail（多單）", value: oLines.join("\n"), inline: false })
  }

  const embeds = [
    {
      title: `${titlePrefix}｜${mktName}`,
      description: `配置方案：**${data.profileName}**（本金 NT$${(data.capitalNtd ?? 1_400_000).toLocaleString()}）`,
      url: MXF_URL,
      color,
      fields,
      footer: { text: `嚴格收盤 K 確認 · 零前視重繪 · ${data.scannedAt}` },
    },
  ]

  const tgLines = [
    `<b>${escapeHtml(titlePrefix)}</b>｜<b>${escapeHtml(mktName)}</b>`,
    `💰 現價 <code>${fmt(data.liveQuote?.lastPrice)}</code> (${fmtSignPct(data.liveQuote?.diffRate)})｜<code>${escapeHtml(data.scannedAt)}</code>`,
    rsi ? `① <b>60m RSI</b>：${escapeHtml(rsi.verdictTitle)} (RSI=${fmt(rsi.indicators?.rsi14)})` : "",
    obv ? `② <b>30m OBV</b>：${escapeHtml(obv.verdictTitle)}` : "",
  ].filter(Boolean)

  return { discordEmbeds: embeds, telegramHtml: tgLines.join("\n") }
}

