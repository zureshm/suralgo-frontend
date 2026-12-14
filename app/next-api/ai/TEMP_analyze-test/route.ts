import { NextResponse } from "next/server";
import { getAiGuardSettings, buildCompactCandles, buildMarketMetrics, buildSystemPrompt, buildSystemPromptWithVolume, getProviderConfig, getNextApiKey, analyzeMarketRegimeLocal, analyzeMarketRegimeLocalV2, analyzeMarketRegimeLocalV3, analyzeMarketRegimeLocalV4 } from "@/lib/ai-guard";

// POST /next-api/ai/TEMP_analyze-test — parse pasted CSV candle data, build prompt, call AI provider
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { candleText, symbol, apiKey } = body;

    if (!candleText || typeof candleText !== "string") {
      return NextResponse.json({ error: "No candle data provided" }, { status: 400 });
    }

    const settings = getAiGuardSettings();
    const effectiveApiKey = apiKey || getNextApiKey();
    const provider = settings.provider || "groq";

    if (provider !== "local" && provider !== "local_v2" && provider !== "local_v3" && provider !== "local_v4" && !effectiveApiKey) {
      const providerConfig = getProviderConfig(provider);
      return NextResponse.json({ error: `No API key configured. Set your ${providerConfig.providerName} API key in AI Guard settings first.` }, { status: 400 });
    }

    // Parse CSV lines: time,open,high,low,close[,volume]
    const lines = candleText.trim().split("\n");
    const candles: { time: string; open: number; high: number; low: number; close: number; volume?: number }[] = [];

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.toLowerCase().startsWith("time,") || trimmed.toLowerCase().startsWith("date,")) continue;

      const parts = trimmed.split(",");
      if (parts.length < 5) continue;

      const time = parts[0].trim();
      const o = parseFloat(parts[1]);
      const h = parseFloat(parts[2]);
      const l = parseFloat(parts[3]);
      const cl = parseFloat(parts[4]);
      const vol = parts.length >= 6 ? parseFloat(parts[5]) : undefined;

      if (isNaN(o) || isNaN(h) || isNaN(l) || isNaN(cl)) continue;

      candles.push({ time, open: o, high: h, low: l, close: cl, volume: vol && !isNaN(vol) ? vol : undefined });
    }

    if (candles.length === 0) {
      return NextResponse.json({ error: "No valid candle data found. Expected format: time,open,high,low,close[,volume]" }, { status: 400 });
    }

    const candleCount = settings.candlesCount || 120;
    const displaySymbol = symbol || "TEST_SYMBOL";

    // Local rule engine V1 — no API key or fetch needed
    if (provider === "local") {
      const result = analyzeMarketRegimeLocal(displaySymbol, candles);
      return NextResponse.json({
        candleCount: candles.length,
        usedCount: Math.min(candles.length, candleCount),
        parsed: {
          marketRegime: result.marketRegime,
          blockEntry: result.blockEntry,
          suggestExit: result.suggestExit,
          confidence: result.confidence,
          reason: result.reason,
          rangeHigh: result.rangeHigh,
          rangeLow: result.rangeLow,
        },
        ruleBreakdown: result.ruleBreakdown || [],
        model: "Local Rule Engine V1",
      });
    }

    // Local rule engine V2 (Choppy & Spike Guard) — no API key or fetch needed
    if (provider === "local_v2") {
      const result = analyzeMarketRegimeLocalV2(displaySymbol, candles);
      return NextResponse.json({
        candleCount: candles.length,
        usedCount: Math.min(candles.length, candleCount),
        parsed: {
          marketRegime: result.marketRegime,
          blockEntry: result.blockEntry,
          suggestExit: result.suggestExit,
          confidence: result.confidence,
          reason: result.reason,
          rangeHigh: result.rangeHigh,
          rangeLow: result.rangeLow,
        },
        ruleBreakdown: result.ruleBreakdown || [],
        model: "Local V2 (Choppy & Spike Guard)",
      });
    }

    // Local rule engine V3 (Swift Trend Sniper) — no API key or fetch needed
    if (provider === "local_v3") {
      const result = analyzeMarketRegimeLocalV3(displaySymbol, candles);
      return NextResponse.json({
        candleCount: candles.length,
        usedCount: Math.min(candles.length, candleCount),
        parsed: {
          marketRegime: result.marketRegime,
          blockEntry: result.blockEntry,
          suggestExit: result.suggestExit,
          confidence: result.confidence,
          reason: result.reason,
          rangeHigh: result.rangeHigh,
          rangeLow: result.rangeLow,
        },
        ruleBreakdown: result.ruleBreakdown || [],
        model: "Local V3 (Swift Trend Sniper)",
      });
    }

    // Local rule engine V4 (Choppy Filter) — no API key or fetch needed
    if (provider === "local_v4") {
      const result = analyzeMarketRegimeLocalV4(displaySymbol, candles);
      return NextResponse.json({
        candleCount: candles.length,
        usedCount: Math.min(candles.length, candleCount),
        parsed: {
          marketRegime: result.marketRegime,
          blockEntry: result.blockEntry,
          suggestExit: result.suggestExit,
          confidence: result.confidence,
          reason: result.reason,
          rangeHigh: result.rangeHigh,
          rangeLow: result.rangeLow,
        },
        ruleBreakdown: result.ruleBreakdown || [],
        model: "Local V4 (Choppy Filter)",
      });
    }

    const config = getProviderConfig(provider);

    const recentCandlesCount = settings.recentCandlesCount || 30;
    const useVolume = settings.considerVolume || false;
    const useHA = settings.useHeikinAshi !== false;

    // Build the same prompt structure as production
    const metrics = buildMarketMetrics(candles, candleCount, recentCandlesCount, useVolume, useHA);
    const compactCandles = buildCompactCandles(candles, candleCount, useVolume, useHA);

    const candleFormat = useVolume ? "time,open,high,low,close,volume" : "time,open,high,low,close";
    const candleType = useHA ? "Heikin-Ashi OHLC" : "raw OHLC";
    let userPrompt = `Symbol: ${displaySymbol}\n`;
    userPrompt += `${metrics}\n\n`;
    userPrompt += `Candles (${Math.min(candles.length, candleCount)}, 1-min ${candleType}, format: ${candleFormat}):\n${compactCandles}`;

    const systemPrompt = useVolume ? buildSystemPromptWithVolume(recentCandlesCount, useHA) : buildSystemPrompt(recentCandlesCount, useHA);

    // Call AI provider
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), settings.thinkingLevel === "low" ? 90000 : 15000);

    const res = await fetch(config.url, {
      method: "POST",
      headers: config.headers(effectiveApiKey),
      body: JSON.stringify(config.buildBody(systemPrompt, userPrompt, settings.thinkingLevel === "low" ? 8192 : 1024)),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return NextResponse.json({
        error: `${config.providerName} API error: ${res.status} ${res.statusText}`,
        rawResponse: errText,
      }, { status: 502 });
    }

    const data = await res.json();
    const content = config.parseContent(data);

    let parsed: unknown = null;
    try {
      const cleaned = content.replace(/```/g, "").replace(/^\s*json\s*/i, "").trim();
      const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
      if (jsonMatch) parsed = JSON.parse(jsonMatch[0]);
    } catch {
      // AI returned non-JSON
    }

    return NextResponse.json({
      candleCount: candles.length,
      usedCount: Math.min(candles.length, candleCount),
      promptSent: userPrompt,
      rawResponse: content,
      parsed,
      model: settings.model || "openai/gpt-oss-20b",
    });
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") {
      return NextResponse.json({ error: "AI API timeout (15s)" }, { status: 504 });
    }
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }
}
