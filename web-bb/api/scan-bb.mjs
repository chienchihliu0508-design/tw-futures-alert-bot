import { getTaipeiNow, runBBScan, validateRiskParams } from "../lib/scan-ssf-bb.mjs";

export default async function handler(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, max-age=0");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ ok: false, error: "Method Not Allowed" });
  }

  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const mode = url.searchParams.get("mode") || "core";
    const strategy = url.searchParams.get("strategy") || "bb_multi_lo";
    const rawCustom = url.searchParams.get("custom") || "";

    // Independent server-side validation: explicit 0 / negative / blank / out-of-range -> HTTP 400
    const rawCap = url.searchParams.has("capital") ? url.searchParams.get("capital") : undefined;
    const rawRisk = url.searchParams.has("riskPct") ? url.searchParams.get("riskPct") : undefined;
    const riskCheck = validateRiskParams({ capital: rawCap, riskPct: rawRisk });
    if (!riskCheck.ok) {
      return res.status(400).json({
        ok: false,
        code: "INVALID_RISK_PARAMS",
        error: riskCheck.error,
        scannedAt: getTaipeiNow().iso,
      });
    }

    const data = await runBBScan({
      mode,
      strategy,
      rawCustom,
      capitalNtd: riskCheck.capitalNtd,
      riskPct: riskCheck.riskPct,
    });

    return res.status(200).json(data);
  } catch (err) {
    const isRange = err instanceof RangeError;
    return res.status(isRange ? 400 : 502).json({
      ok: false,
      error: err?.message || "掃描個股期貨布林遲滯訊號失敗，請稍後重試",
      scannedAt: getTaipeiNow().iso,
    });
  }
}
