import { escapeHtml } from "./notify.mjs"

function fmt(v) {
  return v == null || !Number.isFinite(v) ? "—" : String(v)
}

function fmtSignPct(v) {
  return v == null || !Number.isFinite(v) ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`
}

function fmtNtd(v) {
  return v == null || !Number.isFinite(v) ? "—" : `NT$${Math.round(v).toLocaleString()}`
}

function fmtUsd(v) {
  return v == null || !Number.isFinite(v)
    ? "—"
    : `US$${Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 })}`
}

export function buildV3TestPayload(clockIso, configSummary) {
  const embeds = [
    {
      title: "✅ v3.0 雙核心實證推播引擎 — 連線測試成功",
      description:
        "僅推送通過 **10 年嚴格防弊＋2 倍滑價壓測＋CI95 > 0（5/5 PASS）** 的雙核心引擎：**① 台灣微台日線 MA60（PF 3.04）** ＋ **② 海外 MNQ/MGC 4H 跨日波段（Sharpe 1.33）**。",
      color: 0x0f7b4b,
      fields: [
        {
          name: "v3.0 雲端排程（台北時間 UTC+8）",
          value: [
            "• **台灣底倉（週一～五）**：`08:47` 開盤鎖定硬停損 ＋ `13:47` 日盤收盤確認",
            "• **海外 4H 雙引擎（Globex 18:00 EST 錨定）**：每 4H 收盤後 5 分鐘（`03:05 / 07:05 / 11:05 / 15:05 / 19:05 / 23:05`）掃描，有新起爆／出場／觸損立即推播，無訊號時僅於 `19:05` 彙整一次",
          ].join("\n"),
          inline: false,
        },
        { name: "目前啟用設定", value: configSummary, inline: false },
        { name: "測試時間", value: clockIso, inline: true },
      ],
      footer: { text: "tw-futures-alert-bot v3.0 · 10Y 5/5 Verified Dual-Engine Alerts" },
    },
  ]

  const telegramHtml = [
    `<b>✅ v3.0 雙核心實證推播引擎 — 連線測試成功</b>`,
    `① 台灣微台日線 MA60（08:47 開盤鎖定 / 13:47 收盤確認）`,
    `② 海外 MNQ + MGC 4H 波段（每 4H 收盤監控，新訊號即時推播＋每日 19:05 摘要）`,
    `⚙️ ${escapeHtml(configSummary)}`,
    `🕒 <code>${escapeHtml(clockIso)}</code>`,
  ].join("\n")

  return { discordEmbeds: embeds, telegramHtml }
}

/**
 * 引擎 ①：台指期（TMF / MXF / TXF）日線 MA60 順勢波段推播卡片
 */
export function buildDailyMA60Payload(data, titleOverride = null) {
  const phase = data.phase || "close_confirm"
  const prod = data.product || { cid: "TMF", label: "微型臺指期 TMF", pointValue: 10 }
  const bar = data.latestBar || {}
  const prev = data.prevBar || {}
  const ind = data.indicators || {}
  const stopAlert = data.activeStopAlert || null

  const isOpenLock = phase === "open_lock"
  const plan = isOpenLock ? data.todayOpenStopPlan : data.nextOpenStopPlan
  const sizing = isOpenLock ? data.todayOpenSizing : data.nextOpenSizing

  const heading =
    titleOverride ||
    (isOpenLock
      ? `⏰ 【08:47 開盤鎖定】${prod.label} 日線 MA60（v3.0 引擎①）`
      : `🔔 【13:47 收盤確認】${prod.label} 日線 MA60（v3.0 引擎①）`)

  let color = 0x475569
  if (stopAlert?.triggered) {
    color = 0xdc262d
  } else if (isOpenLock) {
    color = prev.wasAboveMa60 ? 0x0f7b4b : 0x475569
  } else if (data.eodSignal === "ENTER_LONG_NEXT_OPEN" || data.eodSignal === "HOLD_LONG") {
    color = 0x0f7b4b
  } else if (data.eodSignal === "EXIT_LONG_NEXT_OPEN") {
    color = 0xc0262d
  }

  let headlineAction = data.eodActionTitle || "⚪ 空手觀望"
  let actionDesc = data.eodActionDetail || ""

  if (isOpenLock) {
    if (prev.wasAboveMa60) {
      headlineAction = `🟢 昨日收盤 (${fmt(prev.close)}) > MA60 (${fmt(prev.ma60)}) → 今日開盤做多／續抱`
      actionDesc = `今日實際日盤開盤價 **${fmt(bar.open)}**，已依昨日 ATR14 (${fmt(prev.atr14)}) 鎖定今日初始硬停損價 **${fmt(plan?.stopPrice)}**（${plan?.capRule || "2×ATR"}，距開盤 -${fmt(plan?.stopDist)} 點 / -${fmt(plan?.stopPct)}%）。請進場同時直接掛好 MIT 硬停損單！`
    } else {
      headlineAction = `⚪ 昨日收盤 (${fmt(prev.close)}) ≤ MA60 (${fmt(prev.ma60)}) → 今日開盤空手／平倉`
      actionDesc =
        "昨日收盤位於 MA60 下方。若原本持有多單，請於今日開盤市價全數平倉離場；空手者維持空手，嚴禁抄底、禁做空、禁賣 Sell Put。"
    }
  }

  const sizingText = sizing
    ? [
        `• 本金 **${fmtNtd(sizing.capitalTwd)}**｜槓桿上限 **${sizing.maxLeverage}x**（最多 ${sizing.maxLotsByLeverage} 口）｜風險上限 **${sizing.riskPctPerTrade}%**（${fmtNtd(sizing.riskBudgetTwd)}）`,
        sizing.overRiskWarning
          ? `• ⚠️ **建議口數：0 口（單口風險過大）** — 1 口停損風險 ${fmtNtd(sizing.riskPerLotTwd)}（${sizing.oneLotRiskPct}%）已超過 ${sizing.riskPctPerTrade}% 上限，嚴禁超額開倉！`
          : `• **建議口數：${sizing.recommendedLots} 口 ${prod.cid}**｜實際風險 **${fmtNtd(sizing.actualRiskTwd)} (${sizing.actualRiskPct}%)**｜實質槓桿 **${sizing.actualLeverage}x**`,
        `• 對照：1 口風險 ${fmtNtd(sizing.riskPerLotTwd)} (${sizing.oneLotRiskPct}%) / 槓桿 ${sizing.oneLotLeverage}x｜若採 1% 極保守上限可打 ${sizing.maxLotsBy1Pct} 口`,
      ].join("\n")
    : "—"

  const stopPlanText = plan
    ? [
        `• ${isOpenLock ? "今日實際開盤價" : "明日預估開盤基準（今日收盤）"}：**${fmt(plan.entryOpen)}**`,
        `• 初始硬停損 **Stop**：**\`${fmt(plan.stopPrice)}\`**（-${fmt(plan.stopDist)} 點 / -${fmt(plan.stopPct)}%｜觸發規則：${plan.capRule}）`,
        `• 試算明細：2.0×ATR14 = ${fmt(plan.atr2xDist)} 點 vs 5% 上限 = ${fmt(plan.pct5Dist)} 點（取較小值）`,
      ].join("\n")
    : "—"

  const fields = [
    {
      name: `日盤報價（${bar.date || "—"} · ${bar.contract || prod.cid}）`,
      value: `開 \`${fmt(bar.open)}\` 高 \`${fmt(bar.high)}\` 低 \`${fmt(bar.low)}\` 收 **\`${fmt(bar.close)}\`**`,
      inline: false,
    },
    {
      name: "MA60 趨勢位置",
      value: `MA60 **\`${fmt(ind.ma60)}\`**\n差距 ${ind.distToMa60Pts >= 0 ? "+" : ""}${fmt(ind.distToMa60Pts)} 點 (${fmtSignPct(ind.distToMa60Pct)})`,
      inline: true,
    },
    {
      name: "波動環境 (ATR14)",
      value: `今日 ATR14 **\`${fmt(ind.atr14)}\`** (${fmt(ind.atrPct)}%)\n昨日 ATR14 \`${fmt(ind.prevAtr14)}\``,
      inline: true,
    },
    {
      name: isOpenLock ? "🎯 今日開盤鎖定硬停損（直接掛 MIT）" : "🎯 明日開盤硬停損預覽（以今日收盤試算）",
      value: stopPlanText,
      inline: false,
    },
    {
      name: "💰 合規倉位與風險試算",
      value: sizingText,
      inline: false,
    },
  ]

  if (stopAlert) {
    fields.unshift({
      name: stopAlert.triggered ? "🚨 持倉硬停損觸發警報" : "🛡️ 持倉硬停損狀態監控",
      value:
        stopAlert.message +
        (stopAlert.unrealizedPts != null
          ? `\n帳面點數：${stopAlert.unrealizedPts >= 0 ? "+" : ""}${stopAlert.unrealizedPts} 點（進場參考 ${stopAlert.activeEntry}）`
          : ""),
      inline: false,
    })
  }

  const embeds = [
    {
      title: heading,
      description: `**${headlineAction}**\n${actionDesc}`,
      color,
      fields,
      footer: {
        text: `10年實測 PF 3.04 / 9年點數 PF 2.43 (Long-Only · 不看夜盤) · ${data.liveQuoteNote || ""} · ${data.scannedAt || ""}`,
      },
    },
  ]

  const tgLines = [
    `<b>${escapeHtml(heading)}</b>`,
    `<b>${escapeHtml(headlineAction)}</b>`,
    ``,
  ]
  if (stopAlert) {
    tgLines.push(`<b>${escapeHtml(stopAlert.message)}</b>`, ``)
  }
  tgLines.push(
    `📊 日盤 (<code>${escapeHtml(bar.date || "—")}</code>｜<code>${escapeHtml(bar.contract || prod.cid)}</code>)：開 <code>${fmt(bar.open)}</code> 高 <code>${fmt(bar.high)}</code> 低 <code>${fmt(bar.low)}</code> 收 <b><code>${fmt(bar.close)}</code></b>`,
    `📈 MA60：<b><code>${fmt(ind.ma60)}</code></b>（差距 ${ind.distToMa60Pts >= 0 ? "+" : ""}${fmt(ind.distToMa60Pts)} 點 / ${fmtSignPct(ind.distToMa60Pct)}）`,
    `🌊 ATR14：今日 <code>${fmt(ind.atr14)}</code> (${fmt(ind.atrPct)}%)｜昨日 <code>${fmt(ind.prevAtr14)}</code>`,
    ``
  )
  if (plan) {
    tgLines.push(
      `🎯 <b>${isOpenLock ? "今日開盤鎖定硬停損" : "明日開盤試算硬停損"}</b>：`,
      `  基準 <code>${fmt(plan.entryOpen)}</code> → 停損 <b><code>${fmt(plan.stopPrice)}</code></b> (-${fmt(plan.stopDist)} 點 / -${fmt(plan.stopPct)}%｜${escapeHtml(plan.capRule)})`
    )
  }
  if (sizing) {
    tgLines.push(
      sizing.overRiskWarning
        ? `⚠️ <b>建議口數：0 口</b>（1口風險 ${fmtNtd(sizing.riskPerLotTwd)} / ${sizing.oneLotRiskPct}% 超過 ${sizing.riskPctPerTrade}% 上限）`
        : `💰 <b>建議口數：${sizing.recommendedLots} 口 ${escapeHtml(prod.cid)}</b>（風險 ${fmtNtd(sizing.actualRiskTwd)} / ${sizing.actualRiskPct}%｜槓桿 ${sizing.actualLeverage}x / 上限 ${sizing.maxLeverage}x）`
    )
  }
  tgLines.push(
    ``,
    `📝 ${escapeHtml(actionDesc.replace(/\*\*/g, ""))}`,
    `🛡️ <i>${escapeHtml(data.liveQuoteNote || "")} · ${escapeHtml(data.scannedAt || "")}</i>`
  )

  return {
    discordContent: stopAlert?.triggered
      ? `🚨 **【台指硬停損觸發警報】** ${stopAlert.message}`
      : data.eodSignal === "ENTER_LONG_NEXT_OPEN" && !isOpenLock
        ? `🟢 **【台指新多頭進場訊號】${prod.label} 日盤收盤站上 MA60！**`
        : data.eodSignal === "EXIT_LONG_NEXT_OPEN" && !isOpenLock
          ? `🔴 **【台指趨勢結束平倉訊號】${prod.label} 日盤收盤跌破 MA60！**`
          : undefined,
    discordEmbeds: embeds,
    telegramHtml: tgLines.join("\n"),
  }
}

/**
 * 引擎 ②：海外 Dual 4H（MNQ/US100 ＋ MGC/XAUUSD）推播卡片（同時顯示 2A-突破主引擎與 2B-純MA60）
 */
export function buildGlobal4HPayload(scanData, { titleOverride = null, includeModel2B = true } = {}) {
  const results = scanData.results || []
  const heading =
    titleOverride ||
    (scanData.hasUrgent2A
      ? "🚨 【Dual 4H 2A 交易訊號】MNQ/US100 ＋ MGC/XAUUSD（v3.0 引擎②）"
      : scanData.hasUrgent2B && includeModel2B
        ? "🚨 【Dual 4H 2B 交易訊號】MNQ/US100 ＋ MGC/XAUUSD（v3.0 引擎②）"
        : "🌐 【Dual 4H 每日盤況彙整】MNQ/US100 ＋ MGC/XAUUSD（v3.0 引擎②）")

  const embeds = results.map((r) => {
    const prod = r.product
    const c4 = r.latestClosed4H
    const d1 = r.dailyFilter
    const ind = r.indicators4H
    const m2a = r.model2A
    const m2b = r.model2B
    const sz2a = m2a.sizing
    const sz2b = m2b.sizing

    let color = 0x475569
    if (m2a.activeStopAlert?.triggered || m2b.activeStopAlert?.triggered) {
      color = 0xdc262d
    } else if (m2a.signal === "NEW_LONG_ENTRY" || m2a.signal === "CONTINUATION_LONG") {
      color = 0x0f7b4b
    } else if (m2a.signal === "EXIT_LONG") {
      color = 0xc0262d
    } else if (d1.isBullish) {
      color = 0xb45309
    }

    const s2aLines = [
      `• 狀態：**${m2a.actionTitle}**`,
      `• 進場參考 \`${fmt(m2a.entryRef)}\` → 初始硬停損 **\`${fmt(m2a.stopPrice)}\`**（-${fmt(m2a.stopDist)} 點 / -${fmt(m2a.stopPct)}%｜2×ATR14）`,
      `• 追蹤出場參考：3×ATR 吊燈 **\`${fmt(m2a.chandelier3AtrRef)}\`** ｜ 前 20K 低點 \`${fmt(m2a.exit20LowRef)}\``,
      sz2a
        ? `• 倉位 (${fmtUsd(sz2a.propAccountUsd)} · ${sz2a.riskPct}% = ${fmtUsd(sz2a.riskBudgetUsd)})：Swing CFD **\`${fmt(sz2a.cfdLots)} 手\`** ${prod.propSymbol}（實損 ${fmtUsd(sz2a.cfdActualRiskUsd)}）｜CME 微期 \`${sz2a.microLots} 口\`（1口需 ≥ ${fmtUsd(sz2a.minAccountFor1MicroUsd)}）`
        : "",
    ]
      .filter(Boolean)
      .join("\n")

    const fields = [
      {
        name: `最新已收盤 4H（${c4.labelTpe}）`,
        value: `開 \`${fmt(c4.open)}\` 高 \`${fmt(c4.high)}\` 低 \`${fmt(c4.low)}\` 收 **\`${fmt(c4.close)}\`**${r.formingBar4H ? `\n形成中 4H 現價：\`${fmt(r.formingBar4H.close)}\`` : ""}`,
        inline: false,
      },
      {
        name: `日線 MA60 濾網（${d1.date} 已完成）`,
        value: `${d1.isBullish ? "🟢 多頭允許" : "⚪ 空頭關閉"}｜收 \`${fmt(d1.close)}\` vs MA60 \`${fmt(d1.ma60)}\` (${fmtSignPct(d1.distPct)})`,
        inline: true,
      },
      {
        name: "4H 波動與通道",
        value: `ATR14 \`${fmt(ind.atr14)}\` (${fmt(ind.atrPct)}%)\n20K 區間 \`${fmt(ind.prev20Low)}\` ～ \`${fmt(ind.prev20High)}\``,
        inline: true,
      },
      {
        name: "🏆 主引擎 2A-突破 (3.0ATR · 10年 PF 1.68 / MDD 12%)",
        value: s2aLines,
        inline: false,
      },
    ]

    if (m2a.activeStopAlert) {
      fields.unshift({
        name: m2a.activeStopAlert.triggered ? "🚨 2A 持倉停損觸發" : "🛡️ 2A 持倉追蹤監控",
        value: m2a.activeStopAlert.message,
        inline: false,
      })
    }

    if (includeModel2B) {
      const s2bLines = [
        `• 狀態：**${m2b.actionTitle}**（4H MA60 = \`${fmt(ind.ma60)}\`，距 ${fmtSignPct(ind.distTo4hMa60Pct)}）`,
        `• 初始硬停損 **\`${fmt(m2b.stopPrice)}\`**（-${fmt(m2b.stopDist)} 點 / -${fmt(m2b.stopPct)}%｜${m2b.capRule}）`,
        sz2b
          ? `• 倉位 (${sz2b.riskPct}% = ${fmtUsd(sz2b.riskBudgetUsd)})：Swing CFD **\`${fmt(sz2b.cfdLots)} 手\`**（實損 ${fmtUsd(sz2b.cfdActualRiskUsd)}）`
          : "",
      ]
        .filter(Boolean)
        .join("\n")
      fields.push({
        name: "⚡ 高週轉備選 2B-純MA60（0.35% 考關過關率 88.2%）",
        value: s2bLines,
        inline: false,
      })
      if (m2b.activeStopAlert) {
        fields.push({
          name: m2b.activeStopAlert.triggered ? "🚨 2B 持倉觸損" : "🛡️ 2B 持倉狀態",
          value: m2b.activeStopAlert.message,
          inline: false,
        })
      }
    }

    return {
      title: `${prod.label}｜${m2a.actionTitle}`,
      description: m2a.actionDetail,
      color,
      fields,
      footer: {
        text: `${r.dataSource} · 僅做多 · 請確認 Swing 平台允許隔夜/週末留倉並核對合約點值 · ${scanData.scannedAt}`,
      },
    }
  })

  if (scanData.errors?.length) {
    embeds.push({
      title: "⚠️ 部分海外商品行情抓取失敗",
      description: scanData.errors.map((e) => `• \`${e.id.toUpperCase()}\`: ${e.error}`).join("\n"),
      color: 0xb45309,
    })
  }

  const tgLines = [`<b>${escapeHtml(heading)}</b>`, `🕒 <code>${escapeHtml(scanData.scannedAt)}</code>`, ``]
  for (const r of results) {
    const prod = r.product
    const c4 = r.latestClosed4H
    const d1 = r.dailyFilter
    const ind = r.indicators4H
    const m2a = r.model2A
    const m2b = r.model2B
    tgLines.push(`<b>📌 ${escapeHtml(prod.label)}</b>（${escapeHtml(r.dataSource)}）`)
    if (m2a.activeStopAlert) tgLines.push(`<b>${escapeHtml(m2a.activeStopAlert.message)}</b>`)
    tgLines.push(
      `  4H收 (<code>${escapeHtml(c4.labelTpe)}</code>)：<b><code>${fmt(c4.close)}</code></b>｜ATR14 <code>${fmt(ind.atr14)}</code>`,
      `  日線濾網 (<code>${escapeHtml(d1.date)}</code>)：${d1.isBullish ? "🟢多頭" : "⚪關閉"}（<code>${fmt(d1.close)}</code> vs MA60 <code>${fmt(d1.ma60)}</code>）`,
      `  🏆 <b>2A</b>：${escapeHtml(m2a.actionTitle)}`,
      `     進 <code>${fmt(m2a.entryRef)}</code>｜損 <b><code>${fmt(m2a.stopPrice)}</code></b> (-${fmt(m2a.stopDist)})｜吊燈 <code>${fmt(m2a.chandelier3AtrRef)}</code>｜20低 <code>${fmt(m2a.exit20LowRef)}</code>`
    )
    if (m2a.sizing) {
      tgLines.push(
        `     手數 (${m2a.sizing.riskPct}%)：Swing CFD <b><code>${fmt(m2a.sizing.cfdLots)} 手</code></b>（實損 ${fmtUsd(m2a.sizing.cfdActualRiskUsd)}）｜CME微期 <code>${m2a.sizing.microLots} 口</code>`
      )
    }
    if (includeModel2B) {
      tgLines.push(
        `  ⚡ <b>2B</b>：${escapeHtml(m2b.actionTitle)}｜損 <code>${fmt(m2b.stopPrice)}</code> (${m2b.sizing ? `CFD ${fmt(m2b.sizing.cfdLots)}手` : "—"})`
      )
    }
    tgLines.push(``)
  }
  tgLines.push(`<i>⚠️ 嚴守僅做多＋允許隔夜/跨週末 Swing 帳戶；下單前核對平台每手點值與過夜 Swap。</i>`)

  const urgentTags = []
  for (const r of results) {
    if (r.model2A.isUrgent) urgentTags.push(`${r.product.id.toUpperCase()} 2A: ${r.model2A.signal}`)
    if (includeModel2B && r.model2B.isUrgent) urgentTags.push(`${r.product.id.toUpperCase()} 2B: ${r.model2B.signal}`)
  }

  return {
    discordContent: urgentTags.length > 0 ? `🚨 **【海外 4H 新訊號觸發】** ${urgentTags.join(" ｜ ")}` : undefined,
    discordEmbeds: embeds.slice(0, 10),
    telegramHtml: tgLines.join("\n"),
  }
}
