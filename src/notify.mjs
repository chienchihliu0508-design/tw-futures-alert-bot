export function isValidDiscordWebhook(url) {
  return /^https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d{10,25}\/[A-Za-z0-9_-]{20,}$/.test(
    String(url || "").trim()
  )
}

export function isValidTelegramToken(token) {
  return /^\d{6,15}:[A-Za-z0-9_-]{20,}$/.test(String(token || "").trim())
}

export function isValidTelegramChatId(chatId) {
  return /^-?\d{5,20}$|^@[A-Za-z0-9_]{5,}$/.test(String(chatId || "").trim())
}

export function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

export function getTaipeiClock(nowMs = Date.now()) {
  const t = new Date(nowMs + 8 * 3600 * 1000)
  const y = t.getUTCFullYear()
  const mo = String(t.getUTCMonth() + 1).padStart(2, "0")
  const d = String(t.getUTCDate()).padStart(2, "0")
  const hh = t.getUTCHours()
  const mm = t.getUTCMinutes()
  const ss = t.getUTCSeconds()
  const dow = t.getUTCDay()
  const hhStr = String(hh).padStart(2, "0")
  const mmStr = String(mm).padStart(2, "0")
  const ssStr = String(ss).padStart(2, "0")
  return {
    iso: `${y}-${mo}-${d} ${hhStr}:${mmStr}:${ssStr} +08:00`,
    dateStr: `${y}-${mo}-${d}`,
    hmStr: `${hhStr}:${mmStr}`,
    dow,
    hh,
    mm,
    totalMin: hh * 60 + mm,
  }
}

export function pruneSentKeys(sentKeys, maxAgeHours = 72) {
  const cutoff = Date.now() - maxAgeHours * 3600 * 1000
  const out = {}
  for (const [k, v] of Object.entries(sentKeys || {})) {
    const ts = Date.parse(v)
    if (!Number.isFinite(ts) || ts >= cutoff) out[k] = v
  }
  return out
}

async function fetchWithTimeout(url, init, timeoutMs = 12000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: ctrl.signal })
  } finally {
    clearTimeout(timer)
  }
}

export async function sendDiscord(webhookUrl, username, content, embeds) {
  if (!isValidDiscordWebhook(webhookUrl)) {
    return { ok: false, error: "DISCORD_WEBHOOK_URL 格式不正確" }
  }
  try {
    const res = await fetchWithTimeout(webhookUrl.trim(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: username || "台指＆個股期貨 V4 掃描機器人",
        content: content || undefined,
        embeds: (embeds || []).slice(0, 10),
      }),
    })
    if (!res.ok) {
      const txt = await res.text().catch(() => "")
      return { ok: false, error: `Discord HTTP ${res.status}${txt ? `: ${txt.slice(0, 140)}` : ""}` }
    }
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e?.message || "Discord 連線逾時" }
  }
}

export async function sendTelegram(botToken, chatId, html) {
  if (!isValidTelegramToken(botToken) || !isValidTelegramChatId(chatId)) {
    return { ok: false, error: "TELEGRAM_BOT_TOKEN 或 TELEGRAM_CHAT_ID 格式不正確" }
  }
  try {
    const url = `https://api.telegram.org/bot${botToken.trim()}/sendMessage`
    const res = await fetchWithTimeout(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId.trim(),
        text: String(html || "").slice(0, 4050),
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    })
    const json = await res.json().catch(() => null)
    if (!res.ok || !json?.ok) {
      return { ok: false, error: `Telegram 失敗：${json?.description || `HTTP ${res.status}`}` }
    }
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e?.message || "Telegram 連線逾時" }
  }
}

export async function dispatchAlerts(creds, payload, username) {
  const tasks = []
  if (creds.discordWebhookUrl) {
    tasks.push(
      sendDiscord(creds.discordWebhookUrl, username, payload.discordContent, payload.discordEmbeds).then((r) => ({
        channel: "discord",
        ...r,
      }))
    )
  }
  if (creds.telegramBotToken && creds.telegramChatId) {
    tasks.push(
      sendTelegram(creds.telegramBotToken, creds.telegramChatId, payload.telegramHtml).then((r) => ({
        channel: "telegram",
        ...r,
      }))
    )
  }
  if (tasks.length === 0) {
    return { anySuccess: false, results: [{ channel: "none", ok: false, error: "尚未設定 DISCORD_WEBHOOK_URL 或 TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID" }] }
  }
  const results = await Promise.all(tasks)
  return { anySuccess: results.some((r) => r.ok), results }
}
