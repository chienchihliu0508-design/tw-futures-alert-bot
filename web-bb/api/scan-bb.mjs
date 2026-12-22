import { getTaipeiNow, runBBScan } from "../lib/scan-ssf-bb.mjs";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ ok: false, error: "Method Not Allowed" });
  }

  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const mode = url.searchParams.get("mode") || "core";
    const strategy = url.searchParams.get("strategy") || "bb_multi_lo";
    const rawCustom = url.searchParams.get("custom") || "";
    const capitalNtd = Number(url.searchParams.get("capital")) || 1_400_000;
    const riskPct = Number(url.searchParams.get("riskPct")) || 0.01;

    const data = await runBBScan({
      mode,
      strategy,
      rawCustom,
      capitalNtd,
      riskPct,
    });

    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store, max-age=0");
    return res.status(200).json(data);
  } catch (err) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    return res.status(502).json({
      ok: false,
      error: err?.message || "掃描個股期貨布林遲滯訊號失敗，請稍後重試",
      scannedAt: getTaipeiNow().iso,
    });
  }
}
