import fs from "node:fs";
import path from "node:path";
import { dispatchAlerts, getTaipeiClock, pruneSentKeys } from "./notify.mjs";
import { runBBScan } from "./scan-ssf-bb.mjs";
import { BB_RADAR_URL, buildBBFlipPayload, buildBBSummaryPayload } from "./formatters-bb.mjs";

const STATE_FILE = path.resolve(process.cwd(), "state/bb-sent-cache.json");

function envPositiveNum(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function loadState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    return { sentKeys: pruneSentKeys(parsed?.sentKeys || {}, 72) };
  } catch {
    return { sentKeys: {} };
  }
}

function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

async function main() {
  const runMode = (process.env.RUN_MODE || "auto").trim().toLowerCase();
  const strategy = (process.env.BB_STRATEGY || "bb_multi_lo").trim().toLowerCase();
  const rawCustom = (process.env.SSF_CUSTOM_TICKERS || "").trim();
  const capitalNtd = envPositiveNum("ACCOUNT_CAPITAL_NTD", 1_400_000);
  const riskPct = envPositiveNum("RISK_PER_TRADE_PCT", 0.01);
  const clock = getTaipeiClock();

  const creds = {
    discordWebhookUrl: (process.env.DISCORD_WEBHOOK_URL || "").trim(),
    telegramBotToken: (process.env.TELEGRAM_BOT_TOKEN || "").trim(),
    telegramChatId: (process.env.TELEGRAM_CHAT_ID || "").trim(),
  };

  const hasDiscord = Boolean(creds.discordWebhookUrl);
  const hasTelegram = Boolean(creds.telegramBotToken && creds.telegramChatId);
  console.log(`[bb-alert-bot] Taipei: ${clock.iso} | mode=${runMode} | strategy=${strategy} | Discord=${hasDiscord} | Telegram=${hasTelegram}`);

  if (!hasDiscord && !hasTelegram) {
    console.error("[bb-alert-bot] 未設定 DISCORD_WEBHOOK_URL 或 Telegram 密鑰，略過推播。");
    process.exitCode = 1;
    return;
  }

  // Scan both Core 15 (+TX + custom) and Dynamic Top 25 (shares 60m TAIFEX history cache!)
  const coreScan = await runBBScan({
    mode: "core",
    strategy,
    rawCustom,
    capitalNtd,
    riskPct,
  });
  const dynScan = await runBBScan({
    mode: "dynamic",
    strategy,
    rawCustom: "",
    capitalNtd,
    riskPct,
  });

  const coreCids = new Set(coreScan.items.map((x) => x.cid));
  const dynamicFlips = dynScan.items.filter(
    (it) =>
      !coreCids.has(it.cid) &&
      (it.verdict === "NEW_BUY" || it.verdict === "ADD_BUY" || it.verdict === "FULL_EXIT" || it.verdict === "TRIM_EXIT")
  );
  const coreFlips = coreScan.items.filter(
    (it) =>
      it.verdict === "NEW_BUY" || it.verdict === "ADD_BUY" || it.verdict === "FULL_EXIT" || it.verdict === "TRIM_EXIT"
  );
  const allFlips = [...coreFlips, ...dynamicFlips];

  console.log("[bb-alert-bot] core counts:", JSON.stringify(coreScan.counts), "dynamicFlips:", dynamicFlips.length);

  if (runMode === "test") {
    const payload = {
      discordEmbeds: [
        {
          title: "✅ 個股期貨布林遲滯雷達 — 連線測試成功",
          url: BB_RADAR_URL,
          color: 0x0e7a53,
          description: `已成功連線臺灣期交所官方行情！\n排程推播時段：週一～五 **13:20 尾盤預警** 與 **14:00 正式收盤確認**（次日開盤執行）。`,
          fields: [
            { name: "策略引擎", value: coreScan.strategyMeta?.name || strategy, inline: true },
            { name: "即時互動網頁", value: BB_RADAR_URL, inline: true },
          ],
          footer: { text: clock.iso },
        },
      ],
      telegramHtml: `<b>✅ 個股期貨布林遲滯雷達連線測試成功</b>\n🔗 <a href="${BB_RADAR_URL}">${BB_RADAR_URL}</a>`,
    };
    const res = await dispatchAlerts(creds, payload, "布林遲滯實戰雷達");
    console.log("[bb-alert-bot] test dispatch:", JSON.stringify(res));
    if (!res.anySuccess) process.exitCode = 1;
    return;
  }

  if (runMode === "summary_now") {
    const summaryPayload = buildBBSummaryPayload(
      coreScan,
      dynamicFlips,
      "📡 【即時掃描實戰日報】布林遲滯通道（個股期貨＋台指期）"
    );
    const res = await dispatchAlerts(creds, summaryPayload, "布林遲滯實戰雷達");
    console.log("[bb-alert-bot] summary_now dispatch:", JSON.stringify(res));
    if (!res.anySuccess) process.exitCode = 1;

    if (allFlips.length > 0) {
      const flipPayload = buildBBFlipPayload(
        allFlips,
        clock.iso,
        coreScan.strategyMeta?.name || strategy,
        "🚨 【今日通道翻轉明細】明日開盤執行參考"
      );
      const res2 = await dispatchAlerts(creds, flipPayload, "布林遲滯實戰雷達");
      console.log("[bb-alert-bot] flips dispatch:", JSON.stringify(res2));
    }
    return;
  }

  // Scheduled Auto Mode: 13:10-13:44 TPE pre-close warning; 13:45-14:30 TPE official post-close digest
  const state = loadState();
  const isWeekday = clock.dow >= 1 && clock.dow <= 5;
  if (!isWeekday) {
    console.log("[bb-alert-bot] Weekend — skip auto push.");
    return;
  }

  const isPreClose = clock.totalMin >= 13 * 60 + 10 && clock.totalMin <= 13 * 60 + 44;
  const isPostClose = clock.totalMin >= 13 * 60 + 45 && clock.totalMin <= 14 * 60 + 35;

  if (!isPreClose && !isPostClose) {
    console.log(`[bb-alert-bot] Off-window (${clock.hmStr} TPE) — skip auto push.`);
    return;
  }

  const slot = isPostClose ? "POST_1400" : "PRE_1320";
  const dedupKey = `BB|${clock.dateStr}|${slot}|${strategy}`;
  if (state.sentKeys[dedupKey]) {
    console.log(`[bb-alert-bot] Already sent ${dedupKey}, skipping.`);
    return;
  }

  const heading = isPostClose
    ? "🔔 【14:00 正式收盤確認】布林遲滯通道（明日開盤執行總表）"
    : "⏱️ 【13:20 尾盤預警】布林遲滯通道（收盤前提前檢查）";

  const summaryPayload = buildBBSummaryPayload(coreScan, dynamicFlips, heading);
  const res = await dispatchAlerts(creds, summaryPayload, "布林遲滯實戰雷達");
  console.log(`[bb-alert-bot] ${slot} summary dispatch:`, JSON.stringify(res));

  if (res.anySuccess) {
    state.sentKeys[dedupKey] = new Date().toISOString();
    if (allFlips.length > 0) {
      const flipPayload = buildBBFlipPayload(
        allFlips,
        clock.iso,
        coreScan.strategyMeta?.name || strategy,
        isPostClose ? "🚨 【正式確認翻轉】明日 08:45 開盤執行" : "⚡ 【尾盤逼近翻轉】請留意 13:45 收盤確認"
      );
      await dispatchAlerts(creds, flipPayload, "布林遲滯實戰雷達");
    }
    saveState(state);
  } else {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("[bb-alert-bot] Fatal:", err);
  process.exitCode = 1;
});
