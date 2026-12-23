// Server-side trade engine singleton

// Runs setInterval on the Node.js server so browser tab throttling cannot affect it.

// Replicates ALL logic from StrategyTimerProvider + dashboard SL/Target monitoring.

// Persists state to data/trades.json so it survives server restarts.



import fs from "fs";
import path from "path";

import { getAiGuardSettings, isAiGuardActive, analyzeMarketRegime, loadAiSettingsFromDisk, addAiLog, addAiErrorLog, type AiSuggestion, type AiAnalysisResult } from "./ai-guard";
import { getNiftyCandleState, NiftyCandle } from "./nifty-live";

// Rolling price ticks per symbol for backtracking momentum check
const symbolPriceHistory: Record<string, number[]> = {};
let lastScalpCandleTime = "";
let lastHoldCandleTime = "";
let watchSawTargetCE = false;
let watchDippedBelowCE = false;
let watchSawTargetPE = false;
let watchDippedBelowPE = false;

// Per-symbol premium baseline for scalping confirmation — the option LTP
// sampled at each NIFTY 1-min rollover (= the option's price at the previous
// candle's close). Fire requires current LTP ≥ baseline × (1 + pct%).
const scalpPremiumBaseline: Record<string, { price: number; candleTime: string }> = {};

// Engulfing-reversal scalp — live engulfing candle must reach ≥1.25× the base
// candle's body and cover the base open within its first 30s, then sustain
// that height for trendScalpHoldSec before it can fire mid-candle.
let engulfSustainStartCE: number | null = null;
let engulfSustainStartPE: number | null = null;
let engulfArmedCE = false;
let engulfArmedPE = false;

// Engulfing-reversal extended — same trigger rules as above, but with 2–5
// small middle candles between the base and the live engulfing candle.
let engulfExtSustainStartCE: number | null = null;
let engulfExtSustainStartPE: number | null = null;
let engulfExtArmedCE = false;
let engulfExtArmedPE = false;

// Reversal-room gate — at most one "no room" skip log per candle per side.
let reversalRoomSkipLoggedCE = false;
let reversalRoomSkipLoggedPE = false;

// ── Trend-following scalp state ──
// Armed setup = latest counter-trend NIFTY candle's break level; persists
// until it fires, is vetoed by an EMA15 touch, or the EMA alignment flips.
interface TrendArm {
  setupTime: string;
  level: number;
  baseline: Record<string, number>; // option LTP snapshot at arm time, per symbol
}
let trendArmCE: TrendArm | null = null;
let trendArmPE: TrendArm | null = null;
let trendHoldStartCE: number | null = null; // elapsedSec when the break began
let trendHoldStartPE: number | null = null;
let lastTrendSeenCandleTime = "";  // candle rollover marker for arming/resets
let lastTrendScalpCandleTime = ""; // one trend-scalp fire per candle
let trendLiveLow = Infinity;       // live candle price extremes — combined with
let trendLiveHigh = -Infinity;     // candle open they give the body edge for the EMA15 veto

// ── Trend-jumping scalp state ──
// Armed at candle close when the last 3 completed candles form a clean
// directional run (same direction, monotonic closes, bodies clear of EMA15,
// wicks smaller than bodies). Lives only for the immediately-following
// candle — fires the moment LTP exceeds the 3-candle extreme.
let jumpArmCE: TrendArm | null = null;
let jumpArmPE: TrendArm | null = null;
let lastJumpSeenCandleTime = "";   // candle rollover marker for setup eval
let lastTrendJumpCandleTime = "";  // one jump fire per candle



const API_URL = process.env.NEXT_PUBLIC_API_BASE_URL!;
const STRATEGY_URL = process.env.NEXT_PUBLIC_STRATEGY_API_URL!;
const ANGELONE_EXECUTION_URL = process.env.NEXT_PUBLIC_TRADE_EXECUTION_URL || "http://localhost:5000";
const FLATTRADE_EXECUTION_URL = process.env.NEXT_PUBLIC_FLATTRADE_EXECUTION_URL || "http://localhost:5001";
const ZERODHA_EXECUTION_URL = process.env.NEXT_PUBLIC_ZERODHA_EXECUTION_URL || process.env.NEXT_PUBLIC_ZERODA_EXECUTION_URL || "http://localhost:5002";

// Active broker execution URL — updated when user connects/disconnects a broker
let activeBrokerUrl: string = ANGELONE_EXECUTION_URL;

export function setActiveBrokerUrl(url: string) {
  activeBrokerUrl = url;
  console.log(`[trade-engine] Active broker URL set to: ${url}`);
  if (url === ANGELONE_EXECUTION_URL) loadAngelContracts();
}

export function getActiveBrokerUrl(): string {
  return activeBrokerUrl;
}

// Auto-detect which broker is logged in (called on engine start)
async function detectActiveBroker() {
  for (const [label, url] of [["angelone", ANGELONE_EXECUTION_URL], ["flattrade", FLATTRADE_EXECUTION_URL], ["zerodha", ZERODHA_EXECUTION_URL]] as const) {
    try {
      const res = await fetch(`${url}/auth/status`);
      const data = await res.json();
      if (data.isLoggedIn) {
        activeBrokerUrl = url;
        console.log(`[trade-engine] Detected active broker: ${label} at ${url}`);
        if (url === ANGELONE_EXECUTION_URL) loadAngelContracts();
        return;
      }
    } catch {
      // server not reachable
    }
  }
  console.log(`[trade-engine] No broker logged in — defaulting to Angel One URL`);
}



const DB_PATH = path.join(process.cwd(), "data", "trades.json");
const HISTORY_DB_PATH = path.join(process.cwd(), "data", "history.json");

// Add a symbol to angel-feed active strategy symbols (fire-and-forget)
function tryAddActiveStrategySymbol(symbol: string) {
  console.log(`[trade-engine] Notifying feed server to start monitoring ${symbol}...`);
  fetch(`${API_URL}/active-strategy-symbols`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ symbol }),
  })
    .then(() => console.log(`[trade-engine] Notified feed server for ${symbol}`))
    .catch((e) => console.error(`[trade-engine] Failed to notify feed server for ${symbol}:`, e));
}

// Remove a symbol from angel-feed active strategy symbols if no other trade uses it
function tryRemoveActiveStrategySymbol(symbol: string) {
  const stillUsed =
    waitingTrades.some((t) => t.symbol === symbol) ||
    activeTrades.some((t) => t.symbol === symbol && t.status === "ACTIVE");
  if (!stillUsed) {
    fetch(`${API_URL}/active-strategy-symbols`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ symbol }),
    }).catch(() => {});

    // Also purge the symbol's strategy-server state (candle history + last
    // evaluated signal) so a stale frozen eval can't refire on re-add.
    fetch(`${STRATEGY_URL}/remove-symbol`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ symbol }),
    }).catch(() => {});
  }
}

// Full sync: ensure port 2000 activeStrategySymbols matches current waiting+active trades
async function syncActiveStrategySymbols() {
  try {
    const res = await fetch(`${API_URL}/active-strategy-symbols`);
    const data = await res.json();
    const current: string[] = Array.isArray(data.symbols) ? data.symbols : [];

    const desired = new Set<string>();
    for (const t of waitingTrades) desired.add(t.symbol);
    for (const t of activeTrades) {
      if (t.status === "ACTIVE") desired.add(t.symbol);
    }

    // Add missing symbols
    for (const sym of desired) {
      if (!current.includes(sym)) {
        await fetch(`${API_URL}/active-strategy-symbols`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ symbol: sym }),
        }).catch(() => {});
      }
    }

    console.log("[trade-engine] Synced active strategy symbols to feed server:", [...desired]);
  } catch {
    // Feed server not running
  }
}

// Infer exchange from symbol name: SENSEX options → BFO, everything else → NFO
function getExchangeForSymbol(symbol: string): string {
  return symbol && symbol.startsWith("SENSEX") ? "BFO" : "NFO";
}

// Flattrade's BFO resolver only understands its native NorenAPI SENSEX format
// (SENSEX26D1882000CE). An Angel wire symbol (SENSEX18DEC2682000CE) makes its
// strike regex grab the merged "yy"+"strike" digits → never resolves → order
// rejected. Convert Angel → NorenAPI weekly format here; Angel/Zerodha paths
// keep the wire symbol untouched.
const FLATTRADE_MONTH_CODES: Record<string, string> = {
  JAN: "1", FEB: "2", MAR: "3", APR: "4", MAY: "5", JUN: "6",
  JUL: "7", AUG: "8", SEP: "9", OCT: "O", NOV: "N", DEC: "D",
};

function toFlattradeSymbol(symbol: string): string {
  const m = symbol.match(/^(SENSEX)(\d{2})([A-Z]{3})(\d{2})(\d+)(CE|PE)$/);
  if (!m) return symbol;
  const [, name, dd, mmm, yy, strike, opt] = m;
  const monthCode = FLATTRADE_MONTH_CODES[mmm];
  if (!monthCode) return symbol;
  // Last expiry of the month is the monthly contract → SENSEX26DEC82000CE;
  // every other expiry is weekly → SENSEX26D1882000CE.
  const monthIdx = Object.keys(FLATTRADE_MONTH_CODES).indexOf(mmm);
  const expiry = new Date(2000 + Number(yy), monthIdx, Number(dd));
  const weekLater = new Date(expiry.getFullYear(), expiry.getMonth(), expiry.getDate() + 7);
  const isMonthly = weekLater.getMonth() !== expiry.getMonth();
  return isMonthly
    ? `${name}${yy}${mmm}${strike}${opt}`
    : `${name}${yy}${monthCode}${dd}${strike}${opt}`;
}

// Angel orders need Angel's own contract name + symboltoken. Angel's execution
// server looks the token up from whatever feed runs on :2000 — with the
// Zerodha feed that returns a Kite token (wrong instrument). Resolve both from
// Angel's public scrip master here instead, keyed by the wire symbol
// (NAME + DD + MMM + YY + strike + CE/PE). Strikes in the file are ×100.
const ANGEL_SCRIP_MASTER_URL = "https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json";
const ANGEL_CONTRACTS_TTL_MS = 6 * 60 * 60 * 1000;
let angelContracts: Record<string, { symbol: string; token: string }> | null = null;
let angelContractsLoadedAt = 0;
let angelContractsLoading: Promise<void> | null = null;

function loadAngelContracts(): Promise<void> {
  if (angelContracts && Date.now() - angelContractsLoadedAt < ANGEL_CONTRACTS_TTL_MS) return Promise.resolve();
  if (angelContractsLoading) return angelContractsLoading;
  angelContractsLoading = (async () => {
    try {
      const res = await fetch(ANGEL_SCRIP_MASTER_URL);
      const rows: { token?: string; symbol?: string; name?: string; expiry?: string; strike?: string; instrumenttype?: string; exch_seg?: string }[] = await res.json();
      const map: Record<string, { symbol: string; token: string }> = {};
      for (const r of rows) {
        if (r.instrumenttype !== "OPTIDX") continue;
        if (!((r.exch_seg === "NFO" && r.name === "NIFTY") || (r.exch_seg === "BFO" && r.name === "SENSEX"))) continue;
        const exp = /^(\d{2})([A-Z]{3})\d{2}(\d{2})$/.exec(String(r.expiry || ""));
        const opt = /(CE|PE)$/.exec(String(r.symbol || ""));
        const strike = Math.round(parseFloat(String(r.strike)) / 100);
        if (!exp || !opt || !r.token || !r.symbol || !Number.isFinite(strike)) continue;
        map[`${r.name}${exp[1]}${exp[2]}${exp[3]}${strike}${opt[1]}`] = { symbol: r.symbol, token: String(r.token) };
      }
      angelContracts = map;
      angelContractsLoadedAt = Date.now();
      console.log(`[trade-engine] Angel scrip master loaded — ${Object.keys(map).length} NIFTY/SENSEX option contracts`);
    } catch (e) {
      console.error("[trade-engine] Angel scrip master load failed:", e instanceof Error ? e.message : e);
    } finally {
      angelContractsLoading = null;
    }
  })();
  return angelContractsLoading;
}

async function resolveAngelContract(symbol: string): Promise<{ symbol: string; token: string } | null> {
  await loadAngelContracts();
  return angelContracts?.[symbol] ?? null;
}

// Send real broker order to trade-execution backend (fire-and-forget)
function sendBrokerOrder(symbol: string, qty: number, side: "BUY" | "SELL") {
  const brokerUrl = activeBrokerUrl;
  const exchange = getExchangeForSymbol(symbol);

  const buildRequest = async (): Promise<{ endpoint: string; body: Record<string, unknown> }> => {
    if (brokerUrl === ANGELONE_EXECUTION_URL) {
      const angel = await resolveAngelContract(symbol);
      if (angel) {
        // /orders/exit on Angel drops symbolToken, so exits go through
        // /orders/place as a SELL carrying the resolved token.
        return {
          endpoint: "/orders/place",
          body: { symbol: angel.symbol, symbolToken: angel.token, qty, side, orderType: "MARKET", productType: "INTRADAY", exchange },
        };
      }
    }
    const orderSymbol = brokerUrl === FLATTRADE_EXECUTION_URL ? toFlattradeSymbol(symbol) : symbol;
    return side === "BUY"
      ? { endpoint: "/orders/place", body: { symbol: orderSymbol, qty, side: "BUY", orderType: "MARKET", productType: "INTRADAY", exchange } }
      : { endpoint: "/orders/exit", body: { symbol: orderSymbol, qty, side: "BUY", exchange } }; // exit a BUY position
  };

  buildRequest()
    .then(({ endpoint, body }) => fetch(`${brokerUrl}${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }))
    .then(async (res) => {
      const data = await res.json().catch(() => ({}));
      if (data.success) {
        const logMsg = `[BROKER] ${side} order SUCCESS for ${symbol} qty=${qty} orderId=${data.orderId || "N/A"}`;
        console.log(`[trade-engine] ${logMsg}`);
        addLogToActive(symbol, logMsg);
      } else {
        const reason = data.message || (data.errors ? data.errors.join(", ") : "unknown");
        const logMsg = `[BROKER] ${side} order FAILED for ${symbol}: ${reason}`;
        console.error(`[trade-engine] ${logMsg}`);
        addLogToActive(symbol, logMsg);
        // Revert trade state on BUY rejection so P/L doesn't tick on a phantom position
        if (side === "BUY") {
          revertRejectedBuy(symbol);
        }
      }
      persistState();
    })
    .catch((err) => {
      // Network errors (broker unreachable) are NOT reverted — keeps backtest mode working
      const logMsg = `[BROKER] ${side} order ERROR for ${symbol}: ${err.message || err}`;
      console.error(`[trade-engine] ${logMsg}`);
      addLogToActive(symbol, logMsg);
      persistState();
    });
}

// Revert a BUY that was rejected by the broker:
// - set inPosition to false so P/L stops ticking
// - restore pnl to whatever it was before this cycle (pnl is unchanged since only SELL mutates it)
// - clean up tracking sets
// - log the rejection
function revertRejectedBuy(symbol: string) {
  activeTrades = activeTrades.map((trade) => {
    if (trade.symbol !== symbol || trade.status !== "ACTIVE" || !trade.inPosition) return trade;
    return {
      ...trade,
      inPosition: false,
      logs: [...trade.logs, `BUY rejected by broker — position reverted, waiting for next signal`],
      trailingTrailActive: false,
      trailingHighWatermark: undefined,
    };
  });
  // Clean up monitoring state for this position
  const positionKey = `${symbol}-${activeTrades.find(t => t.symbol === symbol)?.entryPrice}`;
  armedPositions.delete(positionKey);
  triggeredPositions.delete(positionKey);
  trailingArmedPositions.delete(positionKey);
}

// Get qty from a trade's lot config
function getTradeQty(trade: { lotSize: number; lotValue: number }): number {
  return trade.lotSize * trade.lotValue;
}



type WaitingTrade = {

  symbol: string;

  price: string;

  stateText: string;

  logs: string[];

  lotSize: number;

  lotValue: number;

  numberOfTrades: number;

  stopLossNumberEnabled: boolean;

  stopLossNumber: number;

  trailingStopLossEnabled: boolean;

  trailingStopLossSteps: number;

  stopLossPercentageEnabled?: boolean;

  stopLossPercentage?: number;

  slMode?: "live" | "candleClose";

  targetPointsEnabled: boolean;

  targetPoints: number;

  targetMode: "live" | "candleClose";

  minToHoldEnabled: boolean;

  minToHold: number;

  minToHoldTrigger: number;

  minToHoldTrailing: boolean;

  minToHoldMode?: "live" | "candleClose";
  minToHoldArmMode?: "live" | "candleClose";

  trailingAfterTargetEnabled: boolean;

  trailingAfterTarget: number;

  trailingMode: "live" | "candleClose";

  rangeEnabled: boolean;

  timeFrom: string;

  timeFromAmpm: string;

  timeTo: string;

  timeToAmpm: string;

  buyOverride?: number;

  waitAfterSellEnabled: boolean;

  waitAfterSellCandles: number;

  sellWhenLossCandlesEnabled: boolean;

  sellWhenLossCandles: number;

  maxProfitLossEnabled: boolean;

  maxProfit: number;

  maxLoss: number;

  reEntryAfterTargetEnabled: boolean;

  reEntryStartCandle: number;
  reEntryCandles: number;
  reEntryPoints: number;
  reEntryPeakCandles?: number;

  reEntryStopLossEnabled: boolean;
  reEntryStopLoss: number;
  reEntryAsTrailingEnabled: boolean;
  reEntryTrailingPoints: number;

  reEntryMinTargetEnabled: boolean;
  reEntryMinTargetPoints: number;
  reEntryMinTargetTrigger: number;
  reEntryMinTargetTrailing: boolean;

  pendingSkippedBuy?: boolean;

  signalReEntryEnabled: boolean;
  triggerTimerEnabled?: boolean;
  triggerTimeEnabled?: boolean;
  triggerPriceEnabled?: boolean;
  triggerHours?: number;
  triggerMinutes?: number;
  triggerSeconds?: number;
  triggerMinPrice?: number;
  triggerMaxPrice?: number;
  autoTriggerBuyPrice?: number;
  autoTriggerBuyMode?: "on" | "below";
};



type ActiveTrade = {

  symbol: string;

  entryPrice: string;

  pnl: number;

  logs: string[];

  lotSize: number;

  lotValue: number;

  numberOfTrades: number;

  stopLossNumberEnabled: boolean;

  stopLossNumber: number;

  trailingStopLossEnabled: boolean;

  trailingStopLossSteps: number;

  stopLossPercentageEnabled?: boolean;

  stopLossPercentage?: number;

  slMode?: "live" | "candleClose";

  targetPointsEnabled: boolean;

  targetPoints: number;

  targetMode: "live" | "candleClose";

  minToHoldEnabled: boolean;

  minToHold: number;

  minToHoldTrigger: number;

  minToHoldTrailing: boolean;

  minToHoldMode?: "live" | "candleClose";
  minToHoldArmMode?: "live" | "candleClose";

  trailingAfterTargetEnabled: boolean;

  trailingAfterTarget: number;

  trailingMode: "live" | "candleClose";

  trailingTrailActive: boolean;

  trailingHighWatermark?: number;

  trailingSlHighWatermark?: number;

  minTargetHighWatermark?: number;

  minTargetLockedPrice?: number;

  rangeEnabled: boolean;

  timeFrom: string;

  timeFromAmpm: string;

  timeTo: string;

  timeToAmpm: string;

  inPosition: boolean;

  completedCycles: number;

  entryTime?: string;
  entryCandleTime?: string;
  entryTimestamp?: number;

  exitTime?: string;

  exitPrice?: string;

  status: "ACTIVE" | "COMPLETED";

  buyOverride?: number;

  waitAfterSellEnabled: boolean;

  waitAfterSellCandles: number;

  sellWhenLossCandlesEnabled: boolean;

  sellWhenLossCandles: number;

  lastSellCandleTime?: string;

  maxProfitLossEnabled: boolean;

  maxProfit: number;

  maxLoss: number;

  reEntryAfterTargetEnabled: boolean;

  reEntryStartCandle: number;
  reEntryCandles: number;
  reEntryPoints: number;
  reEntryPeakCandles?: number;

  reEntryStopLossEnabled: boolean;
  reEntryStopLoss: number;
  reEntryAsTrailingEnabled: boolean;
  reEntryTrailingPoints: number;

  reEntryMinTargetEnabled: boolean;
  reEntryMinTargetPoints: number;
  reEntryMinTargetTrigger: number;
  reEntryMinTargetTrailing: boolean;
  isReEntryCycle?: boolean;
  scalpKind?: "reversal" | "trend" | "jumping" | "sumesh" | "suresh" | "labhesh" | "burst";

  watchdogMaxGain?: number;
  watchdogArmedCheckpoint?: number;

  reEntryExitPrice?: number;

  reEntrySellTime?: string;

  reEntryReason?: string;

  pendingSkippedBuy?: boolean;

  signalReEntryEnabled: boolean;

  signalReEntryArmed?: boolean;
  triggerTimerEnabled?: boolean;
  triggerTimeEnabled?: boolean;
  triggerPriceEnabled?: boolean;
  triggerHours?: number;
  triggerMinutes?: number;
  triggerSeconds?: number;
  triggerMinPrice?: number;
  triggerMaxPrice?: number;
  autoTriggerBuyPrice?: number;
  autoTriggerBuyMode?: "on" | "below";
  autoExecuteExitPrice?: number;
  autoExecuteExitDir?: "up" | "down";
};



type TradeHistoryItem = {

  id: string;

  symbol: string;

  pnl: number;

  logs: string[];

  createdAt: string;

  config?: {

    numberOfTrades: number;

    stopLossNumber?: number;

    stopLossNumberEnabled: boolean;

    trailingStopLossEnabled?: boolean;

    trailingStopLossSteps?: number;

    stopLossPercentageEnabled?: boolean;

    stopLossPercentage?: number;

    slMode?: "live" | "candleClose";

    targetPoints?: number;

    targetPointsEnabled: boolean;

    trailingAfterTarget?: number;

    trailingAfterTargetEnabled: boolean;

    minToHold?: number;

    minToHoldEnabled: boolean;

    minToHoldTrigger?: number;

    minToHoldMode?: "live" | "candleClose";
    minToHoldArmMode?: "live" | "candleClose";

    sellWhenLossCandlesEnabled?: boolean;

    sellWhenLossCandles?: number;

  };

};



// ─── In-memory state ───

let waitingTrades: WaitingTrade[] = [];

let activeTrades: ActiveTrade[] = [];

let tradeHistory: TradeHistoryItem[] = [];

let watchlist: string[] = [];

let lastStrategyCandleTime = "";

let lastHandledSignalKey: Record<string, string> = {};

// Trigger Timer state — tracks which symbols have already fired today to prevent re-firing
const triggerTimerFired: Set<string> = new Set();

// ─── Sound event queue (consumed by client via polling) ───
type SoundType = "enter" | "exit" | "profit" | "loss";
let pendingSoundEvents: SoundType[] = [];

function queueSound(type: SoundType) {
  pendingSoundEvents.push(type);
}

export function flushSoundEvents(): SoundType[] {
  const events = pendingSoundEvents;
  pendingSoundEvents = [];
  return events;
}

// --- Total Exit State ---
let totalTargetEnabled = false;
let totalTargetValue = 1200;
let totalLossEnabled = false;
let totalLossValue = -1200;

// --- Auto Cutoff Settings ---
let autoCutoffEnabled = false;
let autoCutoffHours = "03";
let autoCutoffMinutes = "05";
let autoCutoffAmpm = "pm";

export function getAutoCutoffSettings() {
  return { autoCutoffEnabled, autoCutoffHours, autoCutoffMinutes, autoCutoffAmpm };
}

export function setAutoCutoffSettings(settings: {
  autoCutoffEnabled?: boolean;
  autoCutoffHours?: string;
  autoCutoffMinutes?: string;
  autoCutoffAmpm?: string;
}) {
  if (settings.autoCutoffEnabled !== undefined) autoCutoffEnabled = settings.autoCutoffEnabled;
  if (settings.autoCutoffHours !== undefined) autoCutoffHours = settings.autoCutoffHours;
  if (settings.autoCutoffMinutes !== undefined) autoCutoffMinutes = settings.autoCutoffMinutes;
  if (settings.autoCutoffAmpm !== undefined) autoCutoffAmpm = settings.autoCutoffAmpm;
  persistState();
}

// --- Watchdog Settings ---
export interface WatchdogCheckpoint {
  points: number;
  breakBelow: number;
  trailing?: boolean;
}

export interface WatchdogSettings {
  watchdogEnabled: boolean;
  watchdogCheckpoints: WatchdogCheckpoint[];
  watchdogSlEnabled: boolean;
  watchdogSlPoints: number;
  watchdogAiSlEnabled: boolean;
  watchdogAiSlPoints: number;
  scalpingEnabled?: boolean;
  scalpingMinHealthyBody?: number;
  scalpingTargetPoints?: number;
  scalpingTargetBuffer?: number;
  scalpingSymbols?: Record<string, boolean>;
  liveReversalEnabled?: boolean;
  trendScalpEnabled?: boolean;
  scalpingPremiumConfirmPct?: number;
  trendScalpPremiumPct?: number;
  trendScalpHoldSec?: number;
  liveReversalMinHealthyBody?: number;
  liveReversalSlPoints?: number;
  liveReversalSlHoldSec?: number;
  liveReversalRoomMin?: number;
  liveReversalRoomPts?: number;
  pivotZoneWidthAtr?: number;
  pivotZoneRoomAtr?: number;
  scalpMacdFilter?: boolean;
  trendScalpMinHealthyBody?: number;
  trendScalpSlPoints?: number;
  trendScalpSlHoldSec?: number;
  trendJumpEnabled?: boolean;
  trendJumpMinHealthyBody?: number;
  trendJumpSlPoints?: number;
  trendJumpSlHoldSec?: number;
  trendJumpLiqEnabled?: boolean;
  trendJumpLiqBufUp?: number;
  trendJumpLiqBufDown?: number;
  trendJumpLiqRejExit?: number;
  sumeshEnabled?: boolean;
  sumeshMinBody?: number;
  sumeshMinBody2?: number;
  sumeshTriggerPts?: number;
  sumeshSlPoints?: number;
  sumeshSlHoldSec?: number;
  sumeshLiqEnabled?: boolean;
  sumeshLiqBufUp?: number;
  sumeshLiqBufDown?: number;
  sumeshLiqRejExit?: number;
  sureshEnabled?: boolean;
  sureshMinBody?: number;
  sureshTriggerPts?: number;
  sureshHoldSec?: number;
  sureshMaxSec?: number;
  sureshSlPoints?: number;
  sureshSlHoldSec?: number;
  labheshEnabled?: boolean;
  labheshLookback?: number;
  labheshBreakPts?: number;
  labheshSustainSec?: number;
  labheshSlPoints?: number;
  labheshSlHoldSec?: number;
  labheshLiqEnabled?: boolean;
  labheshLiqBufUp?: number;
  labheshLiqBufDown?: number;
  labheshLiqRejExit?: number;
  burstEnabled?: boolean;
  burstMinBody?: number;
  burstRatePts?: number;
  burstRateSec?: number;
  burstNextPts?: number;
  burstSlPoints?: number;
  burstSlHoldSec?: number;
  scalpingMinTargetHoldSec?: number;
}

const DEFAULT_WATCHDOG_CHECKPOINTS: WatchdogCheckpoint[] = [
  { points: 16, breakBelow: 10 },
  { points: 25, breakBelow: 15 },
  { points: 40, breakBelow: 25 },
  { points: 60, breakBelow: 40 },
  { points: 100, breakBelow: 80 },
  { points: 130, breakBelow: 105 },
  { points: 150, breakBelow: 125 },
  { points: 170, breakBelow: 145 },
  { points: 190, breakBelow: 160 },
  { points: 210, breakBelow: 180 },
];

let watchdogEnabled = false;
let watchdogCheckpoints: WatchdogCheckpoint[] = JSON.parse(JSON.stringify(DEFAULT_WATCHDOG_CHECKPOINTS));
let watchdogSlEnabled = false;
let watchdogSlPoints = 15;
let watchdogAiSlEnabled = false;
let watchdogAiSlPoints = 10;
let scalpingEnabled = false;
let scalpingMinHealthyBody = 10;
let scalpingTargetPoints = 6;
let scalpingTargetBuffer = 3;
let scalpingSymbols: Record<string, boolean> = {};
let liveReversalEnabled = true;
let trendScalpEnabled = false;
let scalpingPremiumConfirmPct = 5;
let trendScalpHoldSec = 10;
let liveReversalMinHealthyBody = 10;
let liveReversalSlPoints = 8;
let liveReversalRoomMin = 30;
let liveReversalRoomPts = 40;
let pivotZoneWidthAtr = 0.3;
let pivotZoneRoomAtr = 0.4;
let scalpMacdFilterEnabled = true;
let liveReversalSlHoldSec = 80;
let trendScalpMinHealthyBody = 10;
let trendScalpSlPoints = 8;
let trendScalpSlHoldSec = 80;
let trendJumpEnabled = false;
let trendJumpMinHealthyBody = 10;
let trendJumpSlPoints = 8;
let trendJumpSlHoldSec = 80;
let trendJumpLiqEnabled = false;
let trendJumpLiqBufUp = 15;
let trendJumpLiqBufDown = 15;
let trendJumpLiqRejExit = 5;
let sumeshEnabled = false;
let sumeshMinBody = 20;
let sumeshMinBody2 = 20;
let sumeshTriggerPts = 5;
let sumeshSlPoints = 8;
let sumeshSlHoldSec = 80;
let sumeshLiqEnabled = false;
let sumeshLiqBufUp = 15;
let sumeshLiqBufDown = 15;
let sumeshLiqRejExit = 5;
let sureshEnabled = false;
let sureshMinBody = 20;
let sureshTriggerPts = 5;
let sureshHoldSec = 5;
let sureshMaxSec = 30;
let sureshSlPoints = 8;
let sureshSlHoldSec = 80;
let labheshEnabled = false;
let labheshLookback = 10;
let labheshBreakPts = 5;
let labheshSustainSec = 30;
let labheshSlPoints = 8;
let labheshSlHoldSec = 80;
let labheshLiqEnabled = false;
let labheshLiqBufUp = 15;
let labheshLiqBufDown = 15;
let labheshLiqRejExit = 5;
let burstEnabled = false;
let burstMinBody = 10;
let burstRatePts = 1.5;
let burstRateSec = 1;
let burstNextPts = 5;
let burstSlPoints = 8;
let burstSlHoldSec = 80;
let scalpingMinTargetHoldSec = 10;

// Per-position scalp SL hold tracking — positionKey → ms timestamp of when
// LTP first went to/below the scalp SL level. Resets whenever price recovers.
const scalpSlHoldStart: Record<string, number> = {};

// Per-position min-target hold tracking — positionKey → ms timestamp of when
// price first fell to/below the armed min-target floor. Resets on bounce back.
const minTargetHoldStart: Record<string, number> = {};

// Symbols whose active position was filled via an AI buffer fire — value is the fill time (epoch ms).
// The AI-buffer SL watch arms only for the entry candle + next candle, then self-expires.
const aiBufferedEntryWatch: Record<string, number | undefined> = {};

export function getWatchdogSettings(): WatchdogSettings {
  return {
    watchdogEnabled,
    watchdogCheckpoints: JSON.parse(JSON.stringify(watchdogCheckpoints)),
    watchdogSlEnabled,
    watchdogSlPoints,
    watchdogAiSlEnabled,
    watchdogAiSlPoints,
    scalpingEnabled,
    scalpingMinHealthyBody,
    scalpingTargetPoints,
    scalpingTargetBuffer,
    scalpingSymbols: { ...scalpingSymbols },
    liveReversalEnabled,
    trendScalpEnabled,
    scalpingPremiumConfirmPct,
    trendScalpPremiumPct: scalpingPremiumConfirmPct,
    trendScalpHoldSec,
    liveReversalMinHealthyBody,
    liveReversalSlPoints,
    liveReversalSlHoldSec,
    liveReversalRoomMin,
    liveReversalRoomPts,
    pivotZoneWidthAtr,
    pivotZoneRoomAtr,
    scalpMacdFilter: scalpMacdFilterEnabled,
    trendScalpMinHealthyBody,
    trendScalpSlPoints,
    trendScalpSlHoldSec,
    trendJumpEnabled,
    trendJumpMinHealthyBody,
    trendJumpSlPoints,
    trendJumpSlHoldSec,
    trendJumpLiqEnabled,
    trendJumpLiqBufUp,
    trendJumpLiqBufDown,
    trendJumpLiqRejExit,
    sumeshEnabled,
    sumeshMinBody,
    sumeshMinBody2,
    sumeshTriggerPts,
    sumeshSlPoints,
    sumeshSlHoldSec,
    sumeshLiqEnabled,
    sumeshLiqBufUp,
    sumeshLiqBufDown,
    sumeshLiqRejExit,
    sureshEnabled,
    sureshMinBody,
    sureshTriggerPts,
    sureshHoldSec,
    sureshMaxSec,
    sureshSlPoints,
    sureshSlHoldSec,
    labheshEnabled,
    labheshLookback,
    labheshBreakPts,
    labheshSustainSec,
    labheshSlPoints,
    labheshSlHoldSec,
    labheshLiqEnabled,
    labheshLiqBufUp,
    labheshLiqBufDown,
    labheshLiqRejExit,
    burstEnabled,
    burstMinBody,
    burstRatePts,
    burstRateSec,
    burstNextPts,
    burstSlPoints,
    burstSlHoldSec,
    scalpingMinTargetHoldSec,
  };
}

export function setWatchdogSettings(settings: Partial<WatchdogSettings>) {
  if (typeof settings.watchdogEnabled === "boolean") {
    watchdogEnabled = settings.watchdogEnabled;
  }
  if (typeof settings.watchdogSlEnabled === "boolean") {
    watchdogSlEnabled = settings.watchdogSlEnabled;
  }
  if (typeof settings.watchdogSlPoints === "number" && Number.isFinite(settings.watchdogSlPoints)) {
    watchdogSlPoints = Math.max(0, settings.watchdogSlPoints);
  }
  if (typeof settings.watchdogAiSlEnabled === "boolean") {
    watchdogAiSlEnabled = settings.watchdogAiSlEnabled;
  }
  if (typeof settings.watchdogAiSlPoints === "number" && Number.isFinite(settings.watchdogAiSlPoints)) {
    watchdogAiSlPoints = Math.max(0, settings.watchdogAiSlPoints);
  }
  if (typeof settings.scalpingEnabled === "boolean") {
    scalpingEnabled = settings.scalpingEnabled;
  }
  if (typeof settings.scalpingMinHealthyBody === "number" && Number.isFinite(settings.scalpingMinHealthyBody)) {
    scalpingMinHealthyBody = Math.max(1, settings.scalpingMinHealthyBody);
  }
  if (typeof settings.scalpingTargetPoints === "number" && Number.isFinite(settings.scalpingTargetPoints)) {
    scalpingTargetPoints = Math.max(1, settings.scalpingTargetPoints);
  }
  if (typeof settings.scalpingTargetBuffer === "number" && Number.isFinite(settings.scalpingTargetBuffer)) {
    scalpingTargetBuffer = Math.max(0, settings.scalpingTargetBuffer);
  }
  if (settings.scalpingSymbols && typeof settings.scalpingSymbols === "object") {
    scalpingSymbols = { ...settings.scalpingSymbols };
  }
  if (typeof settings.liveReversalEnabled === "boolean") {
    liveReversalEnabled = settings.liveReversalEnabled;
  }
  if (typeof settings.trendScalpEnabled === "boolean") {
    trendScalpEnabled = settings.trendScalpEnabled;
  }
  if (typeof settings.trendScalpPremiumPct === "number" && Number.isFinite(settings.trendScalpPremiumPct)) {
    scalpingPremiumConfirmPct = Math.max(0, settings.trendScalpPremiumPct);
  }
  if (typeof settings.scalpingPremiumConfirmPct === "number" && Number.isFinite(settings.scalpingPremiumConfirmPct)) {
    scalpingPremiumConfirmPct = Math.max(0, settings.scalpingPremiumConfirmPct);
  }
  if (typeof settings.trendScalpHoldSec === "number" && Number.isFinite(settings.trendScalpHoldSec)) {
    trendScalpHoldSec = Math.max(1, Math.round(settings.trendScalpHoldSec));
  }
  if (typeof settings.liveReversalMinHealthyBody === "number" && Number.isFinite(settings.liveReversalMinHealthyBody)) {
    liveReversalMinHealthyBody = Math.max(1, settings.liveReversalMinHealthyBody);
  }
  if (typeof settings.liveReversalSlPoints === "number" && Number.isFinite(settings.liveReversalSlPoints)) {
    liveReversalSlPoints = Math.max(0, settings.liveReversalSlPoints);
  }
  if (typeof settings.liveReversalRoomMin === "number" && Number.isFinite(settings.liveReversalRoomMin)) {
    liveReversalRoomMin = Math.max(1, Math.round(settings.liveReversalRoomMin));
  }
  if (typeof settings.liveReversalRoomPts === "number" && Number.isFinite(settings.liveReversalRoomPts)) {
    liveReversalRoomPts = Math.max(0, settings.liveReversalRoomPts);
  }
  if (typeof settings.pivotZoneWidthAtr === "number" && Number.isFinite(settings.pivotZoneWidthAtr)) {
    pivotZoneWidthAtr = Math.min(2, Math.max(0.05, settings.pivotZoneWidthAtr));
  }
  if (typeof settings.pivotZoneRoomAtr === "number" && Number.isFinite(settings.pivotZoneRoomAtr)) {
    pivotZoneRoomAtr = Math.min(3, Math.max(0, settings.pivotZoneRoomAtr));
  }
  if (typeof settings.scalpMacdFilter === "boolean") {
    scalpMacdFilterEnabled = settings.scalpMacdFilter;
  }
  if (typeof settings.liveReversalSlHoldSec === "number" && Number.isFinite(settings.liveReversalSlHoldSec)) {
    liveReversalSlHoldSec = Math.max(1, Math.round(settings.liveReversalSlHoldSec));
  }
  if (typeof settings.trendScalpMinHealthyBody === "number" && Number.isFinite(settings.trendScalpMinHealthyBody)) {
    trendScalpMinHealthyBody = Math.max(1, settings.trendScalpMinHealthyBody);
  }
  if (typeof settings.trendScalpSlPoints === "number" && Number.isFinite(settings.trendScalpSlPoints)) {
    trendScalpSlPoints = Math.max(0, settings.trendScalpSlPoints);
  }
  if (typeof settings.trendScalpSlHoldSec === "number" && Number.isFinite(settings.trendScalpSlHoldSec)) {
    trendScalpSlHoldSec = Math.max(1, Math.round(settings.trendScalpSlHoldSec));
  }
  if (typeof settings.trendJumpEnabled === "boolean") {
    trendJumpEnabled = settings.trendJumpEnabled;
  }
  if (typeof settings.trendJumpMinHealthyBody === "number" && Number.isFinite(settings.trendJumpMinHealthyBody)) {
    trendJumpMinHealthyBody = Math.max(1, settings.trendJumpMinHealthyBody);
  }
  if (typeof settings.trendJumpSlPoints === "number" && Number.isFinite(settings.trendJumpSlPoints)) {
    trendJumpSlPoints = Math.max(0, settings.trendJumpSlPoints);
  }
  if (typeof settings.trendJumpSlHoldSec === "number" && Number.isFinite(settings.trendJumpSlHoldSec)) {
    trendJumpSlHoldSec = Math.max(1, Math.round(settings.trendJumpSlHoldSec));
  }
  if (typeof settings.trendJumpLiqEnabled === "boolean") {
    trendJumpLiqEnabled = settings.trendJumpLiqEnabled;
  }
  if (typeof settings.trendJumpLiqBufUp === "number" && Number.isFinite(settings.trendJumpLiqBufUp)) {
    trendJumpLiqBufUp = Math.max(0, settings.trendJumpLiqBufUp);
  }
  if (typeof settings.trendJumpLiqBufDown === "number" && Number.isFinite(settings.trendJumpLiqBufDown)) {
    trendJumpLiqBufDown = Math.max(0, settings.trendJumpLiqBufDown);
  }
  if (typeof settings.trendJumpLiqRejExit === "number" && Number.isFinite(settings.trendJumpLiqRejExit)) {
    trendJumpLiqRejExit = Math.max(0, settings.trendJumpLiqRejExit);
  }
  if (typeof settings.sumeshEnabled === "boolean") {
    sumeshEnabled = settings.sumeshEnabled;
  }
  if (typeof settings.sumeshMinBody === "number" && Number.isFinite(settings.sumeshMinBody)) {
    sumeshMinBody = Math.max(1, settings.sumeshMinBody);
  }
  if (typeof settings.sumeshMinBody2 === "number" && Number.isFinite(settings.sumeshMinBody2)) {
    sumeshMinBody2 = Math.max(1, settings.sumeshMinBody2);
  }
  if (typeof settings.sumeshTriggerPts === "number" && Number.isFinite(settings.sumeshTriggerPts)) {
    sumeshTriggerPts = Math.max(0, settings.sumeshTriggerPts);
  }
  if (typeof settings.sumeshSlPoints === "number" && Number.isFinite(settings.sumeshSlPoints)) {
    sumeshSlPoints = Math.max(0, settings.sumeshSlPoints);
  }
  if (typeof settings.sumeshSlHoldSec === "number" && Number.isFinite(settings.sumeshSlHoldSec)) {
    sumeshSlHoldSec = Math.max(1, Math.round(settings.sumeshSlHoldSec));
  }
  if (typeof settings.sumeshLiqEnabled === "boolean") {
    sumeshLiqEnabled = settings.sumeshLiqEnabled;
  }
  if (typeof settings.sumeshLiqBufUp === "number" && Number.isFinite(settings.sumeshLiqBufUp)) {
    sumeshLiqBufUp = Math.max(0, settings.sumeshLiqBufUp);
  }
  if (typeof settings.sumeshLiqBufDown === "number" && Number.isFinite(settings.sumeshLiqBufDown)) {
    sumeshLiqBufDown = Math.max(0, settings.sumeshLiqBufDown);
  }
  if (typeof settings.sumeshLiqRejExit === "number" && Number.isFinite(settings.sumeshLiqRejExit)) {
    sumeshLiqRejExit = Math.max(0, settings.sumeshLiqRejExit);
  }
  if (typeof settings.sureshEnabled === "boolean") {
    sureshEnabled = settings.sureshEnabled;
  }
  if (typeof settings.sureshMinBody === "number" && Number.isFinite(settings.sureshMinBody)) {
    sureshMinBody = Math.max(1, settings.sureshMinBody);
  }
  if (typeof settings.sureshTriggerPts === "number" && Number.isFinite(settings.sureshTriggerPts)) {
    sureshTriggerPts = Math.max(0, settings.sureshTriggerPts);
  }
  if (typeof settings.sureshHoldSec === "number" && Number.isFinite(settings.sureshHoldSec)) {
    sureshHoldSec = Math.max(1, Math.round(settings.sureshHoldSec));
  }
  if (typeof settings.sureshMaxSec === "number" && Number.isFinite(settings.sureshMaxSec)) {
    sureshMaxSec = Math.max(1, Math.round(settings.sureshMaxSec));
  }
  if (typeof settings.sureshSlPoints === "number" && Number.isFinite(settings.sureshSlPoints)) {
    sureshSlPoints = Math.max(0, settings.sureshSlPoints);
  }
  if (typeof settings.sureshSlHoldSec === "number" && Number.isFinite(settings.sureshSlHoldSec)) {
    sureshSlHoldSec = Math.max(1, Math.round(settings.sureshSlHoldSec));
  }
  if (typeof settings.labheshEnabled === "boolean") {
    labheshEnabled = settings.labheshEnabled;
  }
  if (typeof settings.labheshLookback === "number" && Number.isFinite(settings.labheshLookback)) {
    labheshLookback = Math.max(1, Math.round(settings.labheshLookback));
  }
  if (typeof settings.labheshBreakPts === "number" && Number.isFinite(settings.labheshBreakPts)) {
    labheshBreakPts = Math.max(0, settings.labheshBreakPts);
  }
  if (typeof settings.labheshSustainSec === "number" && Number.isFinite(settings.labheshSustainSec)) {
    labheshSustainSec = Math.max(1, Math.round(settings.labheshSustainSec));
  }
  if (typeof settings.labheshSlPoints === "number" && Number.isFinite(settings.labheshSlPoints)) {
    labheshSlPoints = Math.max(0, settings.labheshSlPoints);
  }
  if (typeof settings.labheshSlHoldSec === "number" && Number.isFinite(settings.labheshSlHoldSec)) {
    labheshSlHoldSec = Math.max(1, Math.round(settings.labheshSlHoldSec));
  }
  if (typeof settings.labheshLiqEnabled === "boolean") {
    labheshLiqEnabled = settings.labheshLiqEnabled;
  }
  if (typeof settings.labheshLiqBufUp === "number" && Number.isFinite(settings.labheshLiqBufUp)) {
    labheshLiqBufUp = Math.max(0, settings.labheshLiqBufUp);
  }
  if (typeof settings.labheshLiqBufDown === "number" && Number.isFinite(settings.labheshLiqBufDown)) {
    labheshLiqBufDown = Math.max(0, settings.labheshLiqBufDown);
  }
  if (typeof settings.labheshLiqRejExit === "number" && Number.isFinite(settings.labheshLiqRejExit)) {
    labheshLiqRejExit = Math.max(0, settings.labheshLiqRejExit);
  }
  if (typeof settings.burstEnabled === "boolean") {
    burstEnabled = settings.burstEnabled;
  }
  if (typeof settings.burstMinBody === "number" && Number.isFinite(settings.burstMinBody)) {
    burstMinBody = Math.max(1, settings.burstMinBody);
  }
  if (typeof settings.burstRatePts === "number" && Number.isFinite(settings.burstRatePts)) {
    burstRatePts = Math.max(0.1, settings.burstRatePts);
  }
  if (typeof settings.burstRateSec === "number" && Number.isFinite(settings.burstRateSec)) {
    burstRateSec = Math.max(1, Math.round(settings.burstRateSec));
  }
  if (typeof settings.burstNextPts === "number" && Number.isFinite(settings.burstNextPts)) {
    burstNextPts = Math.max(0, settings.burstNextPts);
  }
  if (typeof settings.burstSlPoints === "number" && Number.isFinite(settings.burstSlPoints)) {
    burstSlPoints = Math.max(0, settings.burstSlPoints);
  }
  if (typeof settings.burstSlHoldSec === "number" && Number.isFinite(settings.burstSlHoldSec)) {
    burstSlHoldSec = Math.max(1, Math.round(settings.burstSlHoldSec));
  }
  if (typeof settings.scalpingMinTargetHoldSec === "number" && Number.isFinite(settings.scalpingMinTargetHoldSec)) {
    scalpingMinTargetHoldSec = Math.max(1, Math.round(settings.scalpingMinTargetHoldSec));
  }
  if (Array.isArray(settings.watchdogCheckpoints)) {
    watchdogCheckpoints = settings.watchdogCheckpoints.slice(0, DEFAULT_WATCHDOG_CHECKPOINTS.length).map((cp, idx) => ({
      points: Number.isFinite(Number(cp.points)) ? Number(cp.points) : (DEFAULT_WATCHDOG_CHECKPOINTS[idx]?.points ?? 0),
      breakBelow: Number.isFinite(Number(cp.breakBelow)) ? Number(cp.breakBelow) : (DEFAULT_WATCHDOG_CHECKPOINTS[idx]?.breakBelow ?? 0),
      trailing: cp.trailing === true,
    }));
    while (watchdogCheckpoints.length < DEFAULT_WATCHDOG_CHECKPOINTS.length) {
      const idx = watchdogCheckpoints.length;
      watchdogCheckpoints.push({ ...DEFAULT_WATCHDOG_CHECKPOINTS[idx] });
    }
  }
  persistState();
}

export function getTotalExitSettings() {
  return { totalTargetEnabled, totalTargetValue, totalLossEnabled, totalLossValue };
}

export function setTotalExitSettings(settings: { totalTargetEnabled?: boolean; totalTargetValue?: number; totalLossEnabled?: boolean; totalLossValue?: number }) {
  if (settings.totalTargetEnabled !== undefined) totalTargetEnabled = settings.totalTargetEnabled;
  if (settings.totalTargetValue !== undefined) totalTargetValue = settings.totalTargetValue;
  if (settings.totalLossEnabled !== undefined) totalLossEnabled = settings.totalLossEnabled;
  if (settings.totalLossValue !== undefined) totalLossValue = -Math.abs(settings.totalLossValue);
  persistState();
}

function executeTotalExit(reason: string, ltpMap: Record<string, number> = {}) {
  console.log(`[trade-engine] ${reason}`);
  
  for (const trade of activeTrades) {
    if (trade.status === "ACTIVE") {
      const currentLtp = ltpMap[trade.symbol] || lastCandleCloseMap[trade.symbol] || Number(trade.entryPrice);
      let exitPnl = trade.pnl;
      if (trade.inPosition && Number.isFinite(Number(trade.entryPrice))) {
        const qty = trade.lotSize * trade.lotValue;
        exitPnl = trade.pnl + (currentLtp - Number(trade.entryPrice)) * qty;
      }
      forceExitTrade(trade.symbol, String(currentLtp), exitPnl, reason);
    }
  }

  waitingTrades = [];
  persistState();
}

let engineRunning = false;

// Tracks which waiting symbols have received at least one valid signal from the strategy server.
// Used by the frontend to show a loader until the strategy engine is actually processing the symbol.
// Not persisted — resets on server restart (correct: symbol needs to re-init after restart).
const symbolsWithFirstSignal = new Set<string>();

// Tracks per-symbol history fetch status from the feed server (angel-feed).
// 'loading' = history fetch in progress, 'ready' = history loaded, 'failed' = 0 candles
const symbolHistoryStatus: Record<string, { status: string; candleCount: number }> = {};

// "Use Nifty" bindings — symbol → FAKE_CE | FAKE_PE index signal stream.
// Bound symbols get strategy signals from the Nifty50 stream (mirrored for PE)
// instead of their own candles; real LTP still drives entry/exit pricing.
const niftySignalBinding: Record<string, "FAKE_CE" | "FAKE_PE"> = {};
// Bound-symbol candle-close emulation: the option's "close" is frozen to the
// last LTP tick of each completed FAKE candle minute, so candle-close exit
// modes compare a real candle close instead of a live tick.
const boundLastSeenCandle: Record<string, string> = {};
const boundLastTickLtp: Record<string, number> = {};
// Tracks the last real option candle time consumed from /evaluate?symbol=<option>,
// so we only update lastCandleCloseMap when a fresh option close arrives.
const boundLastOptionCandleTime: Record<string, string> = {};
// Persistent latest-known LTP cache across all symbols — updated on every price fetch
const latestKnownLtp: Record<string, number> = {};

// Last SL floor shown in the trade log — reset per entry so each new cycle's
// SL level is logged once ("SL set at ...").
const lastLoggedSlLevel: Record<string, number> = {};

// Rolling last-11 candle closes per signal source (real symbol or FAKE_CE/PE).
// Auto Re-entry uses these for its "beat the highest close of the previous
// 10 candles" breakout check.
const recentCloses: Record<string, number[]> = {};

// Auto Re-entry EMA trend gates — EMAs are computed on /chart-history closes
// (full history; /evaluate only returns a handful of recent candles).
// Cache refreshes once per new candle per signal source.
const RE_ENTRY_EMA_FAST = 10;
const RE_ENTRY_EMA_SLOW = 30;
const RE_ENTRY_EMA_SLOPE_LOOKBACK = 5;
const RE_ENTRY_EMA_HISTORY = 80;
const RE_ENTRY_PEAK_CANDLES = 30;
const reEntryEmaCache: Record<string, { candleTime: string; closes: number[]; highs: number[] }> = {};
const reEntryEmaFetchPending = new Set<string>();

// EMA seeded with the SMA of the first `period` prices — mirrors the chart
// helper in strategy-chart.ts, kept local so lightweight-charts stays out
// of the engine path.
function calculateEMA(prices: number[], period: number): number[] {
  if (!Number.isFinite(period) || period < 1 || prices.length < period) return [];
  const ema: number[] = [];
  const multiplier = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i++) sum += prices[i];
  ema.push(sum / period);
  for (let i = period; i < prices.length; i++) {
    ema.push((prices[i] - ema[ema.length - 1]) * multiplier + ema[ema.length - 1]);
  }
  return ema;
}

// Ring buffer of history-fetch log lines for the Log Monitor page
const historyFetchLogs: string[] = [];
const MAX_HISTORY_LOGS = 200;
function pushHistoryLog(msg: string) {
  const ts = new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  historyFetchLogs.push(`[${ts}] ${msg}`);
  if (historyFetchLogs.length > MAX_HISTORY_LOGS) historyFetchLogs.shift();
}

// Check history status from angel-feed server for a symbol.

// Phase 1: poll every 5s for up to 60s. If not ready, mark "failed".

// Phase 2: keep re-checking every 30s for up to 10 min — angel-feed may

// eventually succeed (e.g. morning history fetch delays). If found ready,

// upgrade status and mark initialized so the frontend error banner clears.

async function checkSymbolHistoryStatus(symbol: string) {

  console.log(`[trade-engine] Starting history status poll for ${symbol}`);
  pushHistoryLog(`Starting history status poll for ${symbol}`);

  const maxAttempts = 12; // Phase 1: ~60s total (every 5s)

  for (let i = 0; i < maxAttempts; i++) {

    try {

      console.log(`[trade-engine] Checking history status for ${symbol} (attempt ${i + 1}/${maxAttempts})...`);
      pushHistoryLog(`Checking history status for ${symbol} (attempt ${i + 1}/${maxAttempts}) — GET ${API_URL}/symbol-history-status/${encodeURIComponent(symbol)}`);

      const res = await fetch(`${API_URL}/symbol-history-status/${encodeURIComponent(symbol)}`);

      const data = await res.json();

      if (data.status === "ready") {

        console.log(`[trade-engine] Symbol ${symbol} history is READY (${data.candleCount || 0} candles)`);
        pushHistoryLog(`Symbol ${symbol} history is READY (${data.candleCount || 0} candles)`);

        symbolHistoryStatus[symbol] = { status: "ready", candleCount: data.candleCount || 0 };

        symbolsWithFirstSignal.add(symbol);

        return;

      }

      if (data.status === "failed") {

        console.error(`[trade-engine] Symbol ${symbol} history fetch FAILED at feed server`);
        pushHistoryLog(`Symbol ${symbol} history fetch FAILED at feed server`);

        break;

      }

    } catch (e) {

      console.warn(`[trade-engine] Feed server unreachable for ${symbol} check, retrying...`);
      pushHistoryLog(`Feed server unreachable for ${symbol} check — ${e instanceof Error ? e.message : String(e)}`);

    }

    await new Promise((r) => setTimeout(r, 5000));

  }

  // Phase 1 ended without "ready" — mark as failed

  if (symbolHistoryStatus[symbol]?.status !== "ready") {

    console.log(`[trade-engine] Phase 1 poll ended for ${symbol} without readiness. Switching to Phase 2 (30s background poll).`);
    pushHistoryLog(`Phase 1 poll ended for ${symbol} without readiness. Switching to Phase 2 (30s background poll).`);

    symbolHistoryStatus[symbol] = { status: "failed", candleCount: 0 };

  }

  // Phase 2: background re-checks every 30s for up to 10 min

  const maxBgAttempts = 20;

  for (let i = 0; i < maxBgAttempts; i++) {

    if (!waitingTrades.some((t) => t.symbol === symbol)) return;

    if (symbolHistoryStatus[symbol]?.status === "ready") return;

    await new Promise((r) => setTimeout(r, 30000));

    if (!waitingTrades.some((t) => t.symbol === symbol)) return;

    try {

      console.log(`[trade-engine] Background history status poll for ${symbol} (attempt ${i + 1}/${maxBgAttempts})...`);
      pushHistoryLog(`Background history status poll for ${symbol} (attempt ${i + 1}/${maxBgAttempts})`);

      const res = await fetch(`${API_URL}/symbol-history-status/${encodeURIComponent(symbol)}`);

      const data = await res.json();

      if (data.status === "ready") {

        console.log(`[trade-engine] Symbol ${symbol} history finally READY (${data.candleCount || 0} candles)`);
        pushHistoryLog(`Symbol ${symbol} history finally READY (${data.candleCount || 0} candles)`);

        symbolHistoryStatus[symbol] = { status: "ready", candleCount: data.candleCount || 0 };

        symbolsWithFirstSignal.add(symbol);

        return;

      }

    } catch (e) {
      pushHistoryLog(`Background poll: Feed server unreachable for ${symbol} — ${e instanceof Error ? e.message : String(e)}`);

    }

  }

}

let intervalId: ReturnType<typeof setInterval> | null = null;



// SL/Target monitoring tracking (same as dashboard refs)

const armedPositions = new Set<string>();

const triggeredPositions = new Set<string>();

const trailingArmedPositions = new Set<string>();

// Throttle RE-ENTRY blocked logs to once per candle (not every 1s tick)
const lastReEntryBlockedCandle: Record<string, string> = {};

const lastCandleCloseMap: Record<string, number> = {};

const lastCandleHigh: Record<string, number> = {};

const lastCandleLow: Record<string, number> = {};

const lastUpwards: Record<string, boolean> = {};

// Grace period after BUY: use only real-time LTP (not stale candle low/high) for SL/Target checks
const lastBuyTimestamp: Record<string, number> = {};
const BUY_GRACE_PERIOD_MS = 5000;

// Track the candle time at which the last BUY happened — prevents strategy exit signals
// (SELL/STOPLOSS/TARGET/REEXIT) from firing on the same candle as entry
const lastBuyCandleTime: Record<string, string> = {};

// Per-symbol last candle time — tracks the latest candle time from strategy signals
const lastCandleTimeMap: Record<string, string> = {};

// Grace period after minimum-target arming: ignore stale candle data for trigger check




// ─── JSON file persistence ───



function loadHistory() {
  try {
    if (fs.existsSync(HISTORY_DB_PATH)) {
      const raw = fs.readFileSync(HISTORY_DB_PATH, "utf-8");
      const data = JSON.parse(raw);
      if (Array.isArray(data)) {
        tradeHistory = data;
      } else if (data && Array.isArray(data.tradeHistory)) {
        tradeHistory = data.tradeHistory;
      }
    }
  } catch (e) {
    console.error("[trade-engine] Failed to load history:", e);
    if (fs.existsSync(HISTORY_DB_PATH)) {
      const backupPath = HISTORY_DB_PATH + ".corrupted";
      try {
        fs.renameSync(HISTORY_DB_PATH, backupPath);
        console.log(`[trade-engine] Moved corrupted history file to ${backupPath}. Starting with fresh history.`);
      } catch (renameErr) {
        console.error("[trade-engine] Failed to backup corrupted history file:", renameErr);
      }
    }
  }
}

function persistHistory() {
  try {
    const dir = path.dirname(HISTORY_DB_PATH);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(HISTORY_DB_PATH, JSON.stringify(tradeHistory, null, 2), "utf-8");
  } catch (e) {
    console.error("[trade-engine] Failed to persist history:", e);
  }
}

function loadState() {
  loadHistory();

  try {

    if (fs.existsSync(DB_PATH)) {

      const raw = fs.readFileSync(DB_PATH, "utf-8");

      const data = JSON.parse(raw);

      if (Array.isArray(data.waitingTrades)) waitingTrades = data.waitingTrades;

      if (Array.isArray(data.activeTrades)) activeTrades = data.activeTrades;

      // Legacy migration: if trades.json still has tradeHistory, migrate to history.json
      let needsRewriteWithoutHistory = false;
      if (Array.isArray(data.tradeHistory) && data.tradeHistory.length > 0) {
        if (tradeHistory.length === 0) {
          tradeHistory = data.tradeHistory;
          persistHistory();
          console.log(`[trade-engine] Migrated ${tradeHistory.length} history items to ${HISTORY_DB_PATH}`);
        }
        needsRewriteWithoutHistory = true;
      }

      if (Array.isArray(data.watchlist)) watchlist = data.watchlist;

      if (typeof data.lastStrategyCandleTime === "string") lastStrategyCandleTime = data.lastStrategyCandleTime;

      if (data.lastHandledSignalKey != null) lastHandledSignalKey = typeof data.lastHandledSignalKey === "string" ? {} : data.lastHandledSignalKey;

      if (typeof data.totalTargetEnabled === "boolean") totalTargetEnabled = data.totalTargetEnabled;
      if (typeof data.totalTargetValue === "number") totalTargetValue = data.totalTargetValue;
      if (typeof data.totalLossEnabled === "boolean") totalLossEnabled = data.totalLossEnabled;
      if (typeof data.totalLossValue === "number") totalLossValue = data.totalLossValue;

      if (data.niftySignalBinding && typeof data.niftySignalBinding === "object") {
        for (const [k, v] of Object.entries(data.niftySignalBinding)) {
          if (v === "FAKE_CE" || v === "FAKE_PE") niftySignalBinding[k] = v;
        }
      }

      if (Array.isArray(data.symbolsWithFirstSignal)) {
        for (const s of data.symbolsWithFirstSignal) {
          if (typeof s === "string") symbolsWithFirstSignal.add(s);
        }
      }
      if (data.symbolHistoryStatus && typeof data.symbolHistoryStatus === "object") {
        for (const [k, v] of Object.entries(data.symbolHistoryStatus)) {
          const entry = v as { status?: unknown; candleCount?: unknown } | null;
          if (entry && typeof entry.status === "string") {
            symbolHistoryStatus[k] = { status: entry.status, candleCount: Number(entry.candleCount) || 0 };
          }
        }
      }
      if (data.lastBuyCandleTime && typeof data.lastBuyCandleTime === "object") {
        for (const [k, v] of Object.entries(data.lastBuyCandleTime)) {
          if (typeof v === "string") lastBuyCandleTime[k] = v;
        }
      }
      if (data.lastCandleTimeMap && typeof data.lastCandleTimeMap === "object") {
        for (const [k, v] of Object.entries(data.lastCandleTimeMap)) {
          if (typeof v === "string") lastCandleTimeMap[k] = v;
        }
      }
      if (typeof data.autoCutoffEnabled === "boolean") autoCutoffEnabled = data.autoCutoffEnabled;
      if (typeof data.autoCutoffHours === "string") autoCutoffHours = data.autoCutoffHours;
      if (typeof data.autoCutoffMinutes === "string") autoCutoffMinutes = data.autoCutoffMinutes;
      if (typeof data.autoCutoffAmpm === "string") autoCutoffAmpm = data.autoCutoffAmpm;

      if (typeof data.watchdogEnabled === "boolean") watchdogEnabled = data.watchdogEnabled;
      if (typeof data.watchdogSlEnabled === "boolean") watchdogSlEnabled = data.watchdogSlEnabled;
      if (typeof data.watchdogSlPoints === "number" && Number.isFinite(data.watchdogSlPoints)) watchdogSlPoints = Math.max(0, data.watchdogSlPoints);
      if (typeof data.watchdogAiSlEnabled === "boolean") watchdogAiSlEnabled = data.watchdogAiSlEnabled;
      if (typeof data.watchdogAiSlPoints === "number" && Number.isFinite(data.watchdogAiSlPoints)) watchdogAiSlPoints = Math.max(0, data.watchdogAiSlPoints);
      if (typeof data.scalpingEnabled === "boolean") scalpingEnabled = data.scalpingEnabled;
      if (typeof data.scalpingMinHealthyBody === "number" && Number.isFinite(data.scalpingMinHealthyBody)) scalpingMinHealthyBody = Math.max(1, data.scalpingMinHealthyBody);
      if (typeof data.scalpingTargetPoints === "number" && Number.isFinite(data.scalpingTargetPoints)) scalpingTargetPoints = Math.max(1, data.scalpingTargetPoints);
      if (typeof data.scalpingTargetBuffer === "number" && Number.isFinite(data.scalpingTargetBuffer)) scalpingTargetBuffer = Math.max(0, data.scalpingTargetBuffer);
      if (data.scalpingSymbols && typeof data.scalpingSymbols === "object") {
        scalpingSymbols = { ...data.scalpingSymbols };
      }
      if (typeof data.liveReversalEnabled === "boolean") liveReversalEnabled = data.liveReversalEnabled;
      if (typeof data.trendScalpEnabled === "boolean") trendScalpEnabled = data.trendScalpEnabled;
      if (typeof data.trendScalpPremiumPct === "number" && Number.isFinite(data.trendScalpPremiumPct)) scalpingPremiumConfirmPct = Math.max(0, data.trendScalpPremiumPct);
      if (typeof data.scalpingPremiumConfirmPct === "number" && Number.isFinite(data.scalpingPremiumConfirmPct)) scalpingPremiumConfirmPct = Math.max(0, data.scalpingPremiumConfirmPct);
      if (typeof data.trendScalpHoldSec === "number" && Number.isFinite(data.trendScalpHoldSec)) trendScalpHoldSec = Math.max(1, Math.round(data.trendScalpHoldSec));
      liveReversalMinHealthyBody = typeof data.liveReversalMinHealthyBody === "number" && Number.isFinite(data.liveReversalMinHealthyBody) ? Math.max(1, data.liveReversalMinHealthyBody) : scalpingMinHealthyBody;
      if (typeof data.liveReversalSlPoints === "number" && Number.isFinite(data.liveReversalSlPoints)) liveReversalSlPoints = Math.max(0, data.liveReversalSlPoints);
      if (typeof data.liveReversalSlHoldSec === "number" && Number.isFinite(data.liveReversalSlHoldSec)) liveReversalSlHoldSec = Math.max(1, Math.round(data.liveReversalSlHoldSec));
      if (typeof data.liveReversalRoomMin === "number" && Number.isFinite(data.liveReversalRoomMin)) liveReversalRoomMin = Math.max(1, Math.round(data.liveReversalRoomMin));
      if (typeof data.liveReversalRoomPts === "number" && Number.isFinite(data.liveReversalRoomPts)) liveReversalRoomPts = Math.max(0, data.liveReversalRoomPts);
      if (typeof data.pivotZoneWidthAtr === "number" && Number.isFinite(data.pivotZoneWidthAtr)) pivotZoneWidthAtr = Math.min(2, Math.max(0.05, data.pivotZoneWidthAtr));
      if (typeof data.pivotZoneRoomAtr === "number" && Number.isFinite(data.pivotZoneRoomAtr)) pivotZoneRoomAtr = Math.min(3, Math.max(0, data.pivotZoneRoomAtr));
      trendScalpMinHealthyBody = typeof data.trendScalpMinHealthyBody === "number" && Number.isFinite(data.trendScalpMinHealthyBody) ? Math.max(1, data.trendScalpMinHealthyBody) : scalpingMinHealthyBody;
      if (typeof data.trendScalpSlPoints === "number" && Number.isFinite(data.trendScalpSlPoints)) trendScalpSlPoints = Math.max(0, data.trendScalpSlPoints);
      if (typeof data.trendScalpSlHoldSec === "number" && Number.isFinite(data.trendScalpSlHoldSec)) trendScalpSlHoldSec = Math.max(1, Math.round(data.trendScalpSlHoldSec));
      if (typeof data.trendJumpEnabled === "boolean") trendJumpEnabled = data.trendJumpEnabled;
      trendJumpMinHealthyBody = typeof data.trendJumpMinHealthyBody === "number" && Number.isFinite(data.trendJumpMinHealthyBody) ? Math.max(1, data.trendJumpMinHealthyBody) : scalpingMinHealthyBody;
      if (typeof data.trendJumpSlPoints === "number" && Number.isFinite(data.trendJumpSlPoints)) trendJumpSlPoints = Math.max(0, data.trendJumpSlPoints);
      if (typeof data.trendJumpSlHoldSec === "number" && Number.isFinite(data.trendJumpSlHoldSec)) trendJumpSlHoldSec = Math.max(1, Math.round(data.trendJumpSlHoldSec));
      if (typeof data.trendJumpLiqEnabled === "boolean") trendJumpLiqEnabled = data.trendJumpLiqEnabled;
      if (typeof data.trendJumpLiqBufUp === "number" && Number.isFinite(data.trendJumpLiqBufUp)) trendJumpLiqBufUp = Math.max(0, data.trendJumpLiqBufUp);
      if (typeof data.trendJumpLiqBufDown === "number" && Number.isFinite(data.trendJumpLiqBufDown)) trendJumpLiqBufDown = Math.max(0, data.trendJumpLiqBufDown);
      if (typeof data.trendJumpLiqRejExit === "number" && Number.isFinite(data.trendJumpLiqRejExit)) trendJumpLiqRejExit = Math.max(0, data.trendJumpLiqRejExit);
      if (typeof data.sumeshEnabled === "boolean") sumeshEnabled = data.sumeshEnabled;
      if (typeof data.sumeshMinBody === "number" && Number.isFinite(data.sumeshMinBody)) sumeshMinBody = Math.max(1, data.sumeshMinBody);
      if (typeof data.sumeshMinBody2 === "number" && Number.isFinite(data.sumeshMinBody2)) sumeshMinBody2 = Math.max(1, data.sumeshMinBody2);
      if (typeof data.sumeshTriggerPts === "number" && Number.isFinite(data.sumeshTriggerPts)) sumeshTriggerPts = Math.max(0, data.sumeshTriggerPts);
      if (typeof data.sumeshSlPoints === "number" && Number.isFinite(data.sumeshSlPoints)) sumeshSlPoints = Math.max(0, data.sumeshSlPoints);
      if (typeof data.sumeshSlHoldSec === "number" && Number.isFinite(data.sumeshSlHoldSec)) sumeshSlHoldSec = Math.max(1, Math.round(data.sumeshSlHoldSec));
      if (typeof data.sumeshLiqEnabled === "boolean") sumeshLiqEnabled = data.sumeshLiqEnabled;
      if (typeof data.sumeshLiqBufUp === "number" && Number.isFinite(data.sumeshLiqBufUp)) sumeshLiqBufUp = Math.max(0, data.sumeshLiqBufUp);
      if (typeof data.sumeshLiqBufDown === "number" && Number.isFinite(data.sumeshLiqBufDown)) sumeshLiqBufDown = Math.max(0, data.sumeshLiqBufDown);
      if (typeof data.sumeshLiqRejExit === "number" && Number.isFinite(data.sumeshLiqRejExit)) sumeshLiqRejExit = Math.max(0, data.sumeshLiqRejExit);
      if (typeof data.sureshEnabled === "boolean") sureshEnabled = data.sureshEnabled;
      if (typeof data.sureshMinBody === "number" && Number.isFinite(data.sureshMinBody)) sureshMinBody = Math.max(1, data.sureshMinBody);
      if (typeof data.sureshTriggerPts === "number" && Number.isFinite(data.sureshTriggerPts)) sureshTriggerPts = Math.max(0, data.sureshTriggerPts);
      if (typeof data.sureshHoldSec === "number" && Number.isFinite(data.sureshHoldSec)) sureshHoldSec = Math.max(1, Math.round(data.sureshHoldSec));
      if (typeof data.sureshMaxSec === "number" && Number.isFinite(data.sureshMaxSec)) sureshMaxSec = Math.max(1, Math.round(data.sureshMaxSec));
      if (typeof data.sureshSlPoints === "number" && Number.isFinite(data.sureshSlPoints)) sureshSlPoints = Math.max(0, data.sureshSlPoints);
      if (typeof data.sureshSlHoldSec === "number" && Number.isFinite(data.sureshSlHoldSec)) sureshSlHoldSec = Math.max(1, Math.round(data.sureshSlHoldSec));
      if (typeof data.labheshEnabled === "boolean") labheshEnabled = data.labheshEnabled;
      if (typeof data.labheshLookback === "number" && Number.isFinite(data.labheshLookback)) labheshLookback = Math.max(1, Math.round(data.labheshLookback));
      if (typeof data.labheshBreakPts === "number" && Number.isFinite(data.labheshBreakPts)) labheshBreakPts = Math.max(0, data.labheshBreakPts);
      if (typeof data.labheshSustainSec === "number" && Number.isFinite(data.labheshSustainSec)) labheshSustainSec = Math.max(1, Math.round(data.labheshSustainSec));
      if (typeof data.labheshSlPoints === "number" && Number.isFinite(data.labheshSlPoints)) labheshSlPoints = Math.max(0, data.labheshSlPoints);
      if (typeof data.labheshSlHoldSec === "number" && Number.isFinite(data.labheshSlHoldSec)) labheshSlHoldSec = Math.max(1, Math.round(data.labheshSlHoldSec));
      if (typeof data.labheshLiqEnabled === "boolean") labheshLiqEnabled = data.labheshLiqEnabled;
      if (typeof data.labheshLiqBufUp === "number" && Number.isFinite(data.labheshLiqBufUp)) labheshLiqBufUp = Math.max(0, data.labheshLiqBufUp);
      if (typeof data.labheshLiqBufDown === "number" && Number.isFinite(data.labheshLiqBufDown)) labheshLiqBufDown = Math.max(0, data.labheshLiqBufDown);
      if (typeof data.labheshLiqRejExit === "number" && Number.isFinite(data.labheshLiqRejExit)) labheshLiqRejExit = Math.max(0, data.labheshLiqRejExit);
      if (typeof data.burstEnabled === "boolean") burstEnabled = data.burstEnabled;
      if (typeof data.burstMinBody === "number" && Number.isFinite(data.burstMinBody)) burstMinBody = Math.max(1, data.burstMinBody);
      if (typeof data.burstRatePts === "number" && Number.isFinite(data.burstRatePts)) burstRatePts = Math.max(0.1, data.burstRatePts);
      if (typeof data.burstRateSec === "number" && Number.isFinite(data.burstRateSec)) burstRateSec = Math.max(1, Math.round(data.burstRateSec));
      if (typeof data.burstNextPts === "number" && Number.isFinite(data.burstNextPts)) burstNextPts = Math.max(0, data.burstNextPts);
      if (typeof data.burstSlPoints === "number" && Number.isFinite(data.burstSlPoints)) burstSlPoints = Math.max(0, data.burstSlPoints);
      if (typeof data.burstSlHoldSec === "number" && Number.isFinite(data.burstSlHoldSec)) burstSlHoldSec = Math.max(1, Math.round(data.burstSlHoldSec));
      if (typeof data.scalpingMinTargetHoldSec === "number" && Number.isFinite(data.scalpingMinTargetHoldSec)) scalpingMinTargetHoldSec = Math.max(1, Math.round(data.scalpingMinTargetHoldSec));
      if (Array.isArray(data.watchdogCheckpoints)) {
        watchdogCheckpoints = data.watchdogCheckpoints.slice(0, DEFAULT_WATCHDOG_CHECKPOINTS.length).map((cp: { points?: unknown; breakBelow?: unknown; trailing?: unknown }, idx: number) => ({
          points: typeof cp.points === "number" ? cp.points : (DEFAULT_WATCHDOG_CHECKPOINTS[idx]?.points ?? 0),
          breakBelow: typeof cp.breakBelow === "number" ? cp.breakBelow : (DEFAULT_WATCHDOG_CHECKPOINTS[idx]?.breakBelow ?? 0),
          trailing: cp.trailing === true,
        }));
        while (watchdogCheckpoints.length < DEFAULT_WATCHDOG_CHECKPOINTS.length) {
          const idx = watchdogCheckpoints.length;
          watchdogCheckpoints.push({ ...DEFAULT_WATCHDOG_CHECKPOINTS[idx] });
        }
      }

      console.log(`[trade-engine] Loaded state from ${DB_PATH} (${waitingTrades.length} waiting, ${activeTrades.length} active) and ${tradeHistory.length} history from ${HISTORY_DB_PATH}`);

      if (needsRewriteWithoutHistory) {
        persistState();
        console.log(`[trade-engine] Rewrote ${DB_PATH} without tradeHistory.`);
      }

    }

  } catch (e) {

    console.error("[trade-engine] Failed to load state:", e);
    
    // If file is corrupted, try to recover by renaming it and starting fresh
    if (fs.existsSync(DB_PATH)) {
      const backupPath = DB_PATH + ".corrupted";
      try {
        fs.renameSync(DB_PATH, backupPath);
        console.log(`[trade-engine] Moved corrupted file to ${backupPath}. Starting with fresh state.`);
      } catch (renameErr) {
        console.error("[trade-engine] Failed to backup corrupted file:", renameErr);
      }
    }

  }

}



let persistInFlight = false;

function persistState() {

  if (persistInFlight) return;

  persistInFlight = true;

  try {

    const dir = path.dirname(DB_PATH);

    if (!fs.existsSync(dir)) {

      fs.mkdirSync(dir, { recursive: true });

    }

    const data = JSON.stringify({

      waitingTrades,

      activeTrades,

      watchlist,

      lastStrategyCandleTime,

      lastHandledSignalKey,

      totalTargetEnabled,
      totalTargetValue,
      totalLossEnabled,
      totalLossValue,

      autoCutoffEnabled,
      autoCutoffHours,
      autoCutoffMinutes,
      autoCutoffAmpm,

      watchdogEnabled,
      watchdogCheckpoints,
      watchdogSlEnabled,
      watchdogSlPoints,
      watchdogAiSlEnabled,
      watchdogAiSlPoints,
      scalpingEnabled,
      scalpingMinHealthyBody,
      scalpingTargetPoints,
      scalpingTargetBuffer,
      scalpingSymbols,
      liveReversalEnabled,
      trendScalpEnabled,
      scalpingPremiumConfirmPct,
      trendScalpHoldSec,
      liveReversalMinHealthyBody,
      liveReversalSlPoints,
      liveReversalSlHoldSec,
      liveReversalRoomMin,
      liveReversalRoomPts,
      pivotZoneWidthAtr,
      pivotZoneRoomAtr,
      trendScalpMinHealthyBody,
      trendScalpSlPoints,
      trendScalpSlHoldSec,
      trendJumpEnabled,
      trendJumpMinHealthyBody,
      trendJumpSlPoints,
      trendJumpSlHoldSec,
      trendJumpLiqEnabled,
      trendJumpLiqBufUp,
      trendJumpLiqBufDown,
      trendJumpLiqRejExit,
      sumeshEnabled,
      sumeshMinBody,
      sumeshMinBody2,
      sumeshTriggerPts,
      sumeshSlPoints,
      sumeshSlHoldSec,
      sumeshLiqEnabled,
      sumeshLiqBufUp,
      sumeshLiqBufDown,
      sumeshLiqRejExit,
      sureshEnabled,
      sureshMinBody,
      sureshTriggerPts,
      sureshHoldSec,
      sureshMaxSec,
      sureshSlPoints,
      sureshSlHoldSec,
      labheshEnabled,
      labheshLookback,
      labheshBreakPts,
      labheshSustainSec,
      labheshSlPoints,
      labheshSlHoldSec,
      labheshLiqEnabled,
      labheshLiqBufUp,
      labheshLiqBufDown,
      labheshLiqRejExit,
      burstEnabled,
      burstMinBody,
      burstRatePts,
      burstRateSec,
      burstNextPts,
      burstSlPoints,
      burstSlHoldSec,
      scalpingMinTargetHoldSec,

      niftySignalBinding,

      symbolsWithFirstSignal: [...symbolsWithFirstSignal],
      symbolHistoryStatus,
      lastBuyCandleTime,
      lastCandleTimeMap,

    }, null, 2);

    try {
      fs.writeFileSync(DB_PATH, data, "utf-8");
    } catch (e) {
      console.error("[trade-engine] Failed to persist state:", e);
    }

    persistInFlight = false;

  } catch (e) {

    persistInFlight = false;

    console.error("[trade-engine] Failed to persist state:", e);

  }

}



// ─── State Cleanup ───

function cleanupStaleState() {
  const validPositionKeys = new Set();
  
  // Collect valid position keys from current active trades
  for (const trade of activeTrades) {
    if (trade.status === "ACTIVE" && trade.inPosition) {
      const positionKey = `${trade.symbol}-${trade.entryPrice}`;
      validPositionKeys.add(positionKey);
    }
  }
  
  // Remove invalid keys from all tracking Sets
  for (const key of armedPositions) {
    if (!validPositionKeys.has(key)) armedPositions.delete(key);
  }
  
  for (const key of triggeredPositions) {
    if (!validPositionKeys.has(key)) triggeredPositions.delete(key);
  }
  
  for (const key of trailingArmedPositions) {
    if (!validPositionKeys.has(key)) trailingArmedPositions.delete(key);
  }

  for (const key of Object.keys(scalpSlHoldStart)) {
    if (!validPositionKeys.has(key)) delete scalpSlHoldStart[key];
  }

  for (const key of Object.keys(minTargetHoldStart)) {
    if (!validPositionKeys.has(key)) delete minTargetHoldStart[key];
  }
}

// AI Guard state
const aiSuggestions: AiSuggestion[] = [];
const lastAiCandleTime: Record<string, string> = {};
const lastAiResult: Record<string, AiAnalysisResult> = {};
// Consecutive SIDEWAYS/CHOPPY candle count per symbol — auto-exit fires when it reaches exitBufferCandles
const pendingSidewaysExits: Record<string, number> = {};
export function clearAiResults() {
  for (const k of Object.keys(lastAiResult)) delete lastAiResult[k];
  for (const k of Object.keys(pendingSidewaysExits)) delete pendingSidewaysExits[k];
  for (const k of Object.keys(pendingBuyBuffer)) delete pendingBuyBuffer[k];
  for (const k of Object.keys(lastAiCandleTime)) delete lastAiCandleTime[k];
  aiSuggestions.length = 0;
}

// Per-symbol AI Guard toggle — AI only analyzes symbols explicitly enabled (default OFF)
const aiSymbolEnabled: Record<string, boolean> = {};

export function setAiSymbolEnabled(symbol: string, enabled: boolean) {
  if (enabled) {
    aiSymbolEnabled[symbol] = true;
  } else {
    delete aiSymbolEnabled[symbol];
    // Clear all AI state for this symbol
    delete lastAiResult[symbol];
    delete lastAiCandleTime[symbol];
    delete pendingBuyBuffer[symbol];
    for (let i = aiSuggestions.length - 1; i >= 0; i--) {
      if (aiSuggestions[i].symbol === symbol) aiSuggestions.splice(i, 1);
    }
  }
}

// AI Guard BUY buffer — holds BUY/REENTER signals waiting for AI trending confirmation
// Keyed by symbol. Each entry: { signalType, bufferedCandleTime, candlesElapsed, originalSignal }
interface PendingBuyBuffer {
  signalType: "BUY" | "REENTER";
  bufferedCandleTime: string;
  candlesElapsed: number;
  originalSignal: unknown;
}
const pendingBuyBuffer: Record<string, PendingBuyBuffer> = {};

// Upsert the waiting-trade AI suggestion for a symbol.
// "ENTRY_BLOCKED" is written only when a real BUY/REENTER was just blocked or buffered;
// "REGIME_CAUTION" is the ordinary advisory state. Returns without writing when no
// waiting trade exists or no AI result has been recorded for the symbol yet.
function upsertWaitingAiSuggestion(signalSymbol: string, type: "ENTRY_BLOCKED" | "REGIME_CAUTION") {
  const aiResult = lastAiResult[signalSymbol];
  if (!aiResult) return;
  if (!waitingTrades.some((t) => t.symbol === signalSymbol)) return;
  const now = new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false });
  for (let i = aiSuggestions.length - 1; i >= 0; i--) {
    if (aiSuggestions[i].symbol === signalSymbol && (aiSuggestions[i].type === "ENTRY_BLOCKED" || aiSuggestions[i].type === "REGIME_CAUTION")) {
      aiSuggestions.splice(i, 1);
    }
  }
  aiSuggestions.push({
    symbol: signalSymbol,
    type,
    marketRegime: aiResult.marketRegime,
    confidence: aiResult.confidence,
    reason: aiResult.reason,
    timestamp: now,
    dismissed: false,
  });
}

// Remove the waiting-trade AI suggestion for a symbol (entry activated or block released).
function clearWaitingAiSuggestion(signalSymbol: string) {
  for (let i = aiSuggestions.length - 1; i >= 0; i--) {
    if (aiSuggestions[i].symbol === signalSymbol && (aiSuggestions[i].type === "ENTRY_BLOCKED" || aiSuggestions[i].type === "REGIME_CAUTION")) {
      aiSuggestions.splice(i, 1);
    }
  }
}

// ─── Helpers ───



function fmtTime(candleTime?: string): string {
  if (candleTime) {
    // If candle time already has seconds (HH:MM:SS from live), use as-is
    const full = String(candleTime).match(/(\d{1,2}:\d{2}:\d{2})/);
    if (full) return full[1];
    // If only HH:MM (CSV backtest), return HH:MM
    const hhmm = String(candleTime).match(/(\d{1,2}:\d{2})/);
    if (hhmm) return hhmm[1];
  }
  // Fallback (Force Buy, manual exit, etc.) — use system time
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function toMinutes(timeStr?: string): number {

  if (!timeStr) return -1;

  const match = String(timeStr).match(/(\d{1,2}):(\d{2})/);

  if (!match) return -1;

  return Number(match[1]) * 60 + Number(match[2]);

}



// Trade-card Time Range gate for scalp watchdogs — the same window the
// strategy BUY path enforces, checked against the current IST clock.
function scalpTimeOk(t: { rangeEnabled?: boolean; timeFrom: string; timeFromAmpm: string; timeTo: string; timeToAmpm: string }): boolean {
  if (!t.rangeEnabled) return true;
  const now = toMinutes(new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour12: false }));
  const start = toMinutes12h(t.timeFrom, t.timeFromAmpm);
  const end = toMinutes12h(t.timeTo, t.timeToAmpm);
  return now < 0 || start < 0 || end < 0 || (now >= start && now <= end);
}

function toMinutes12h(timeStr: string, ampm: string): number {

  const match = String(timeStr).match(/(\d{1,2}):(\d{2})/);

  if (!match) return -1;

  let h = Number(match[1]);

  const m = Number(match[2]);

  if (ampm === "pm" && h < 12) h += 12;

  if (ampm === "am" && h === 12) h = 0;

  return h * 60 + m;

}



function buildConfigSnapshot(trade: ActiveTrade): TradeHistoryItem["config"] {

  return {

    numberOfTrades: trade.numberOfTrades,

    stopLossNumberEnabled: Boolean(trade.stopLossNumberEnabled),

    stopLossNumber: trade.stopLossNumberEnabled ? trade.stopLossNumber : undefined,

    trailingStopLossEnabled: Boolean(trade.trailingStopLossEnabled),

    trailingStopLossSteps: trade.trailingStopLossEnabled ? trade.trailingStopLossSteps : undefined,

    stopLossPercentageEnabled: Boolean(trade.stopLossPercentageEnabled),

    stopLossPercentage: trade.stopLossPercentageEnabled ? trade.stopLossPercentage : undefined,

    slMode: trade.stopLossNumberEnabled ? trade.slMode : undefined,

    targetPointsEnabled: Boolean(trade.targetPointsEnabled),

    targetPoints: trade.targetPointsEnabled ? trade.targetPoints : undefined,

    trailingAfterTargetEnabled: Boolean(trade.trailingAfterTargetEnabled),

    trailingAfterTarget: trade.trailingAfterTargetEnabled ? trade.trailingAfterTarget : undefined,

    minToHoldEnabled: Boolean(trade.minToHoldEnabled),

    minToHold: trade.minToHoldEnabled ? trade.minToHold : undefined,

    minToHoldTrigger: trade.minToHoldEnabled ? trade.minToHoldTrigger : undefined,

    minToHoldMode: trade.minToHoldEnabled ? trade.minToHoldMode : undefined,

    minToHoldArmMode: trade.minToHoldEnabled ? trade.minToHoldArmMode : undefined,

    sellWhenLossCandlesEnabled: Boolean(trade.sellWhenLossCandlesEnabled),

    sellWhenLossCandles: trade.sellWhenLossCandlesEnabled ? trade.sellWhenLossCandles : undefined,

  };

}



function addHistoryEntry(symbol: string, pnl: number, logs: string[], config?: TradeHistoryItem["config"]) {

  const latest = tradeHistory[0];

  const lastLog = logs[logs.length - 1] ?? "";

  const latestLastLog = latest?.logs?.[latest.logs.length - 1] ?? "";

  const now = Date.now();

  const latestCreatedAt = latest?.createdAt ? new Date(latest.createdAt).getTime() : 0;

  if (

    latest &&

    latest.symbol === symbol &&

    latest.pnl === pnl &&

    latest.logs.length === logs.length &&

    latestLastLog === lastLog &&

    (now - latestCreatedAt) < 2000

  ) {

    return;

  }

  tradeHistory = [

    { id: `${symbol}-${Date.now()}`, symbol, pnl, logs, createdAt: new Date().toISOString(), config },

    ...tradeHistory,

  ];

  persistHistory();

}



// ─── Trade lifecycle (mirrors TradeStore functions) ───



function activateWaitingTrade(symbol: string, entryPrice: string, logLine: string) {

  const trade = waitingTrades.find((t) => t.symbol === symbol);

  if (!trade) return;

  queueSound("enter");

  const isScalp = logLine.includes("SCALPING BUY");
  const scalpKind: "reversal" | "trend" | "jumping" | "sumesh" | "suresh" | "labhesh" | "burst" | undefined = logLine.includes("BURST SCALPING BUY") ? "burst" : logLine.includes("LABHESH SCALPING BUY") ? "labhesh" : logLine.includes("SURESH SCALPING BUY") ? "suresh" : logLine.includes("SUMESH SCALPING BUY") ? "sumesh" : logLine.includes("JUMPING SCALPING BUY") ? "jumping" : logLine.includes("TREND SCALPING BUY") ? "trend" : isScalp ? "reversal" : undefined;

  // New entry — reset the logged SL floor so the new cycle's level is logged.
  delete lastLoggedSlLevel[symbol];
  delete lastLoggedSlLevel[`${symbol}-std`];

  // Purge stale position keys — a re-entry at the same price would otherwise
  // inherit the previous cycle's triggered dedup mark and skip all exits.
  const newPositionKey = `${symbol}-${entryPrice}`;
  triggeredPositions.delete(newPositionKey);
  armedPositions.delete(newPositionKey);
  trailingArmedPositions.delete(newPositionKey);
  delete scalpSlHoldStart[newPositionKey];
  delete minTargetHoldStart[newPositionKey];

  const newActive: ActiveTrade = {

    symbol: trade.symbol,

    entryPrice,

    pnl: 0,

    logs: [
      ...trade.logs,
      logLine,
      ...(trade.reEntryAfterTargetEnabled ? [`Auto Re-entry enabled: will re-enter if price exceeds exit between ${trade.reEntryStartCandle ?? 1} & ${trade.reEntryCandles} candles after exit`] : []),
      ...(trade.signalReEntryEnabled ? [`Signal Re-entry enabled: will re-enter on REENTER signal after any exit`] : []),
    ],

    lotSize: trade.lotSize,

    lotValue: trade.lotValue,

    numberOfTrades: trade.numberOfTrades,

    stopLossNumberEnabled: trade.stopLossNumberEnabled,

    stopLossNumber: trade.stopLossNumber,

    trailingStopLossEnabled: trade.trailingStopLossEnabled,

    trailingStopLossSteps: trade.trailingStopLossSteps,

    stopLossPercentageEnabled: trade.stopLossPercentageEnabled,

    stopLossPercentage: trade.stopLossPercentage,

    slMode: trade.slMode,

    trailingSlHighWatermark: Number(entryPrice),

    targetPointsEnabled: isScalp ? false : trade.targetPointsEnabled,

    targetPoints: trade.targetPoints,

    targetMode: trade.targetMode,

    minToHoldEnabled: isScalp ? true : trade.minToHoldEnabled,

    minToHold: isScalp ? scalpingTargetPoints : trade.minToHold,

    minToHoldTrigger: isScalp ? scalpingTargetBuffer : trade.minToHoldTrigger,

    minToHoldTrailing: isScalp ? false : trade.minToHoldTrailing,

    minToHoldMode: isScalp ? "live" : trade.minToHoldMode,

    minToHoldArmMode: isScalp ? "live" : trade.minToHoldArmMode,

    trailingAfterTargetEnabled: trade.trailingAfterTargetEnabled,

    trailingAfterTarget: trade.trailingAfterTarget,

    trailingMode: trade.trailingMode,

    trailingTrailActive: false,

    trailingHighWatermark: undefined,

    minTargetHighWatermark: undefined,

    minTargetLockedPrice: undefined,

    watchdogMaxGain: 0,
    watchdogArmedCheckpoint: undefined,

    rangeEnabled: trade.rangeEnabled,

    timeFrom: trade.timeFrom,

    timeFromAmpm: trade.timeFromAmpm,

    timeTo: trade.timeTo,

    timeToAmpm: trade.timeToAmpm,

    inPosition: true,

    completedCycles: 0,

    buyOverride: trade.buyOverride,

    entryTime: logLine.includes("at ") ? logLine.split("at ")[1] : undefined,
    entryCandleTime: lastCandleTimeMap[symbol] || lastStrategyCandleTime,
    entryTimestamp: Date.now(),

    exitTime: undefined,

    exitPrice: undefined,

    status: "ACTIVE",

    waitAfterSellEnabled: trade.waitAfterSellEnabled,

    waitAfterSellCandles: trade.waitAfterSellCandles,

    sellWhenLossCandlesEnabled: trade.sellWhenLossCandlesEnabled,

    sellWhenLossCandles: trade.sellWhenLossCandles,

    lastSellCandleTime: undefined,

    maxProfitLossEnabled: trade.maxProfitLossEnabled,

    maxProfit: trade.maxProfit,

    maxLoss: trade.maxLoss,

    reEntryAfterTargetEnabled: trade.reEntryAfterTargetEnabled,

    reEntryStartCandle: trade.reEntryStartCandle ?? 1,
    reEntryCandles: trade.reEntryCandles,
    reEntryPoints: trade.reEntryPoints,
    reEntryPeakCandles: trade.reEntryPeakCandles ?? 30,

    reEntryStopLossEnabled: trade.reEntryStopLossEnabled,
    reEntryStopLoss: trade.reEntryStopLoss,
    reEntryAsTrailingEnabled: trade.reEntryAsTrailingEnabled,
    reEntryTrailingPoints: trade.reEntryTrailingPoints,

    reEntryMinTargetEnabled: trade.reEntryMinTargetEnabled,
    reEntryMinTargetPoints: trade.reEntryMinTargetPoints,
    reEntryMinTargetTrigger: trade.reEntryMinTargetTrigger,
    reEntryMinTargetTrailing: trade.reEntryMinTargetTrailing,
    isReEntryCycle: false,
    scalpKind,

    pendingSkippedBuy: false,

    signalReEntryEnabled: trade.signalReEntryEnabled,

    signalReEntryArmed: false,
    triggerTimerEnabled: trade.triggerTimerEnabled,
    triggerTimeEnabled: trade.triggerTimeEnabled,
    triggerPriceEnabled: trade.triggerPriceEnabled,
    triggerHours: trade.triggerHours,
    triggerMinutes: trade.triggerMinutes,
    triggerSeconds: trade.triggerSeconds,
    triggerMinPrice: trade.triggerMinPrice,
    triggerMaxPrice: trade.triggerMaxPrice,
  };



  activeTrades = [...activeTrades, newActive];

  waitingTrades = waitingTrades.filter((t) => t.symbol !== symbol);

  // Reset candle extremes to entry price so stale low/high from the BUY candle
  // cannot trigger a false SL/Target before the next candle arrives.
  const ep = Number(entryPrice);
  if (Number.isFinite(ep)) {
    lastCandleLow[symbol] = ep;
    lastCandleHigh[symbol] = ep;
    lastCandleCloseMap[symbol] = ep;
  }

  // Mark buy timestamp — during grace period, LTP monitoring ignores stale candle low/high
  lastBuyTimestamp[symbol] = Date.now();

  // Track the candle time of this BUY so strategy exit signals on the same candle are blocked
  lastBuyCandleTime[symbol] = lastCandleTimeMap[symbol] || lastStrategyCandleTime;

  // Send real BUY order to broker
  sendBrokerOrder(symbol, getTradeQty(trade), "BUY");

}



function completeActiveTrade(symbol: string, exitPrice: string, logLine: string) {

  // Send real SELL order to broker if in position
  const tradeToExit = activeTrades.find((t) => t.symbol === symbol && t.status === "ACTIVE" && t.inPosition);
  if (tradeToExit) {
    sendBrokerOrder(symbol, getTradeQty(tradeToExit), "SELL");
  }

  activeTrades = activeTrades.map((trade) => {

    if (trade.symbol !== symbol || trade.status !== "ACTIVE") return trade;



    const entry = Number(trade.entryPrice);

    const exit = Number(exitPrice);

    if (Number.isNaN(entry) || Number.isNaN(exit)) {

      return { ...trade, logs: [...trade.logs, logLine, "Trade P/L: invalid price data"] };

    }



    const qty = trade.lotSize * trade.lotValue;

    const cyclePnl = (exit - entry) * qty;

    const totalPnl = trade.pnl + cyclePnl;

    const newCompletedCycles = trade.completedCycles + 1;

    queueSound(cyclePnl >= 0 ? "profit" : "loss");

    if (newCompletedCycles >= trade.numberOfTrades) {

      queueSound("exit");

      const finalLogs = [

        ...trade.logs, logLine,

        `Trade P/L: ${cyclePnl.toFixed(2)}`,

        `Completed ${newCompletedCycles}/${trade.numberOfTrades} trades - Auto-exiting`,

      ];

      addHistoryEntry(trade.symbol, totalPnl, finalLogs, buildConfigSnapshot(trade));

      return {

        ...trade, pnl: totalPnl, inPosition: false, completedCycles: newCompletedCycles,

        exitPrice, logs: finalLogs, status: "COMPLETED" as const,

        trailingTrailActive: false, trailingHighWatermark: undefined,
        watchdogMaxGain: 0, watchdogArmedCheckpoint: undefined,

      };

    }



    // Check max loss/profit immediately after cycle — don't wait for next tick
    if (trade.maxProfitLossEnabled) {
      if (trade.maxLoss > 0 && totalPnl <= -trade.maxLoss) {
        queueSound("exit");
        const finalLogs = [
          ...trade.logs, logLine,
          `Trade P/L: ${cyclePnl.toFixed(2)}`,
          `Cycle ${newCompletedCycles}/${trade.numberOfTrades} completed`,
          `MAX LOSS ₹${trade.maxLoss} reached (P/L: ₹${totalPnl.toFixed(2)}) - Auto-exiting`,
        ];
        addHistoryEntry(trade.symbol, totalPnl, finalLogs, buildConfigSnapshot(trade));
        return {
          ...trade, pnl: totalPnl, inPosition: false, completedCycles: newCompletedCycles,
          exitPrice, logs: finalLogs, status: "COMPLETED" as const,
          trailingTrailActive: false, trailingHighWatermark: undefined,
        watchdogMaxGain: 0, watchdogArmedCheckpoint: undefined,
        };
      }
      if (trade.maxProfit > 0 && totalPnl >= trade.maxProfit) {
        queueSound("exit");
        const finalLogs = [
          ...trade.logs, logLine,
          `Trade P/L: ${cyclePnl.toFixed(2)}`,
          `Cycle ${newCompletedCycles}/${trade.numberOfTrades} completed`,
          `MAX PROFIT ₹${trade.maxProfit} reached (P/L: ₹${totalPnl.toFixed(2)}) - Auto-exiting`,
        ];
        addHistoryEntry(trade.symbol, totalPnl, finalLogs, buildConfigSnapshot(trade));
        return {
          ...trade, pnl: totalPnl, inPosition: false, completedCycles: newCompletedCycles,
          exitPrice, logs: finalLogs, status: "COMPLETED" as const,
          trailingTrailActive: false, trailingHighWatermark: undefined,
        watchdogMaxGain: 0, watchdogArmedCheckpoint: undefined,
        };
      }
    }

    return {

      ...trade, pnl: totalPnl, inPosition: false, completedCycles: newCompletedCycles,

      logs: [...trade.logs, logLine, `Trade P/L: ${cyclePnl.toFixed(2)}`, `Cycle ${newCompletedCycles}/${trade.numberOfTrades} completed`],

      trailingTrailActive: false, trailingHighWatermark: undefined,
        watchdogMaxGain: 0, watchdogArmedCheckpoint: undefined,

    };

  });

}



function forceExitTrade(symbol: string, exitPrice: string, totalPnl: number, logLine: string) {
  queueSound(totalPnl >= 0 ? "profit" : "loss");
  queueSound("exit");

  // Send real SELL order to broker if in position
  const tradeToExit = activeTrades.find((t) => t.symbol === symbol && t.status === "ACTIVE" && t.inPosition);
  if (tradeToExit) {
    sendBrokerOrder(symbol, getTradeQty(tradeToExit), "SELL");
  }

  const exitTradeRef = activeTrades.find((t) => t.symbol === symbol && t.status === "ACTIVE");
  if (exitTradeRef) {
    delete exitTradeRef.autoExecuteExitPrice;
    delete exitTradeRef.autoExecuteExitDir;
  }

  activeTrades = activeTrades.map((trade) => {
    if (trade.symbol !== symbol || trade.status !== "ACTIVE") return trade;

    const currentTime = logLine.split(" at ").pop() || "";
    const sellLog = trade.inPosition ? `SELL triggered for ₹${exitPrice} at ${currentTime}` : "";

    const entry = Number(trade.entryPrice);
    const exit = Number(exitPrice);
    const qty = trade.lotSize * trade.lotValue;
    const cyclePnl = (trade.inPosition && Number.isFinite(entry) && Number.isFinite(exit)) ? (exit - entry) * qty : 0;
    const newCompletedCycles = trade.inPosition ? trade.completedCycles + 1 : trade.completedCycles;

    const finalLogs = [
      ...trade.logs,
      ...(sellLog && sellLog !== logLine ? [sellLog] : []),
      ...(trade.inPosition ? [`Trade P/L: ${cyclePnl.toFixed(2)}`, `Cycle ${newCompletedCycles}/${trade.numberOfTrades} completed`] : []),
      logLine,
      `Total P/L: ${totalPnl.toFixed(2)}`,
    ];

    addHistoryEntry(trade.symbol, totalPnl, finalLogs, buildConfigSnapshot(trade));

    return {
      ...trade,
      pnl: totalPnl,
      inPosition: false,
      completedCycles: newCompletedCycles,
      exitPrice,
      logs: finalLogs,
      status: "COMPLETED" as const,
      trailingTrailActive: false,
      trailingHighWatermark: undefined,
    };
  });
}



function completeCycleWithoutExit(symbol: string, exitPrice: string, logLine: string) {

  // Send real SELL order to broker if in position
  const tradeToExit = activeTrades.find((t) => t.symbol === symbol && t.status === "ACTIVE" && t.inPosition);
  if (tradeToExit) {
    sendBrokerOrder(symbol, getTradeQty(tradeToExit), "SELL");
  }

  // A completed cycle must not carry an armed Auto Execute Exit into the
  // next cycle — clear before the map spreads the trade object.
  const cycleTrade = activeTrades.find((t) => t.symbol === symbol && t.status === "ACTIVE");
  if (cycleTrade) {
    delete cycleTrade.autoExecuteExitPrice;
    delete cycleTrade.autoExecuteExitDir;
    // Stamp sell time on the signal-source candle clock (never wall clock —
    // replayed/fake feeds run candles on their own timeline) so the
    // waitAfterSell guard also applies to LTP-driven exits.
    const sellSrc = niftySignalBinding[symbol] ?? symbol;
    cycleTrade.lastSellCandleTime = lastCandleTimeMap[sellSrc] || lastStrategyCandleTime || cycleTrade.lastSellCandleTime;
  }

  activeTrades = activeTrades.map((trade) => {

    if (trade.symbol !== symbol || trade.status !== "ACTIVE") return trade;



    const entry = Number(trade.entryPrice);

    const exit = Number(exitPrice);

    if (Number.isNaN(entry) || Number.isNaN(exit)) {

      return { ...trade, logs: [...trade.logs, logLine, "Trade P/L: invalid price data"] };

    }



    const qty = trade.lotSize * trade.lotValue;

    const cyclePnl = (exit - entry) * qty;

    const totalPnl = trade.pnl + cyclePnl;

    const newCompletedCycles = trade.completedCycles + 1;

    queueSound(cyclePnl >= 0 ? "profit" : "loss");

    const currentTime = logLine.split(" at ").pop() || "";
    const sellLog = `SELL triggered for ₹${exitPrice} at ${currentTime}`;

    if (newCompletedCycles >= trade.numberOfTrades) {

      queueSound("exit");

      const finalLogs = [

        ...trade.logs, ...(sellLog === logLine ? [logLine] : [sellLog, logLine]),

        `Trade P/L: ${cyclePnl.toFixed(2)}`,

        `Completed ${newCompletedCycles}/${trade.numberOfTrades} trades - Auto-exiting`,

      ];

      addHistoryEntry(trade.symbol, totalPnl, finalLogs, buildConfigSnapshot(trade));

      return {

        ...trade, pnl: totalPnl, inPosition: false, completedCycles: newCompletedCycles,

        exitPrice, logs: finalLogs, status: "COMPLETED" as const,

        trailingTrailActive: false, trailingHighWatermark: undefined,
        watchdogMaxGain: 0, watchdogArmedCheckpoint: undefined,

      };

    }



    // Check max loss/profit immediately after cycle — don't wait for next tick
    if (trade.maxProfitLossEnabled) {
      if (trade.maxLoss > 0 && totalPnl <= -trade.maxLoss) {
        queueSound("exit");
        const finalLogs = [
          ...trade.logs, ...(sellLog === logLine ? [logLine] : [sellLog, logLine]),
          `Trade P/L: ${cyclePnl.toFixed(2)}`,
          `Cycle ${newCompletedCycles}/${trade.numberOfTrades} completed`,
          `MAX LOSS ₹${trade.maxLoss} reached (P/L: ₹${totalPnl.toFixed(2)}) - Auto-exiting`,
        ];
        addHistoryEntry(trade.symbol, totalPnl, finalLogs, buildConfigSnapshot(trade));
        return {
          ...trade, pnl: totalPnl, inPosition: false, completedCycles: newCompletedCycles,
          exitPrice, logs: finalLogs, status: "COMPLETED" as const,
          trailingTrailActive: false, trailingHighWatermark: undefined,
        watchdogMaxGain: 0, watchdogArmedCheckpoint: undefined,
        };
      }
      if (trade.maxProfit > 0 && totalPnl >= trade.maxProfit) {
        queueSound("exit");
        const finalLogs = [
          ...trade.logs, ...(sellLog === logLine ? [logLine] : [sellLog, logLine]),
          `Trade P/L: ${cyclePnl.toFixed(2)}`,
          `Cycle ${newCompletedCycles}/${trade.numberOfTrades} completed`,
          `MAX PROFIT ₹${trade.maxProfit} reached (P/L: ₹${totalPnl.toFixed(2)}) - Auto-exiting`,
        ];
        addHistoryEntry(trade.symbol, totalPnl, finalLogs, buildConfigSnapshot(trade));
        return {
          ...trade, pnl: totalPnl, inPosition: false, completedCycles: newCompletedCycles,
          exitPrice, logs: finalLogs, status: "COMPLETED" as const,
          trailingTrailActive: false, trailingHighWatermark: undefined,
        watchdogMaxGain: 0, watchdogArmedCheckpoint: undefined,
        };
      }
    }

    // Arm Auto Re-Entry only when the exit was profitable — a losing
    // (SL) exit does not re-arm.
    const signalReEntryArmed = trade.signalReEntryEnabled;
    const reEntryInfo = trade.reEntryAfterTargetEnabled && cyclePnl > 0 ? {
      reEntryExitPrice: Number(exitPrice),
      reEntrySellTime: lastStrategyCandleTime || trade.lastSellCandleTime,
      reEntryReason: logLine,
    } : {
      reEntryExitPrice: undefined,
      reEntrySellTime: undefined,
      reEntryReason: undefined,
    };

    let reEntryMsg = `Cycle ${newCompletedCycles}/${trade.numberOfTrades} completed (SL/Target hit - waiting for next signal)`;
    if (trade.reEntryAfterTargetEnabled && cyclePnl > 0) {
      reEntryMsg = `Auto Re-entry armed: watching for price > ${trade.reEntryPeakCandles ?? RE_ENTRY_PEAK_CANDLES}-candle peak +${trade.reEntryPoints || 5} pts between ${trade.reEntryStartCandle ?? 1} & ${trade.reEntryCandles} candles`;
    } else if (trade.reEntryAfterTargetEnabled) {
      reEntryMsg += ` [Auto Re-entry skipped — exit not profitable]`;
    } else {
      reEntryMsg += ` [Auto Re-entry disabled]`;
    }
    if (trade.signalReEntryEnabled) {
      reEntryMsg += ` [Signal Re-entry armed: waiting for REENTER signal]`;
    }

    return {

      ...trade, pnl: totalPnl, inPosition: false, completedCycles: newCompletedCycles,

      logs: [...trade.logs, ...(sellLog === logLine ? [logLine] : [sellLog, logLine]), `Trade P/L: ${cyclePnl.toFixed(2)}`, reEntryMsg],

      trailingTrailActive: false, trailingHighWatermark: undefined,
        watchdogMaxGain: 0, watchdogArmedCheckpoint: undefined,
      trailingSlHighWatermark: undefined,

      signalReEntryArmed,

      ...reEntryInfo,

    };

  });

}



function updateActiveTradeBuy(symbol: string, entryPrice: string, logLine: string, isScalp = false) {

  queueSound("enter");

  // New entry — reset the logged SL floor so the new cycle's level is logged.
  delete lastLoggedSlLevel[symbol];
  delete lastLoggedSlLevel[`${symbol}-std`];

  // Purge stale position keys — a re-entry at the same price would otherwise
  // inherit the previous cycle's triggered dedup mark and skip all exits.
  const newPositionKey = `${symbol}-${entryPrice}`;
  triggeredPositions.delete(newPositionKey);
  armedPositions.delete(newPositionKey);
  trailingArmedPositions.delete(newPositionKey);
  delete scalpSlHoldStart[newPositionKey];
  delete minTargetHoldStart[newPositionKey];

  const matchedTrade = activeTrades.find((t) => t.symbol === symbol && t.status === "ACTIVE");

  activeTrades = activeTrades.map((trade) => {

    if (trade.symbol !== symbol || trade.status !== "ACTIVE") return trade;

    const isReEntry = logLine.includes("RE-ENTRY") || logLine.includes("REENTER");
    const armTrailing = isReEntry && trade.reEntryAsTrailingEnabled && trade.trailingAfterTargetEnabled;
    const reEntryLogs = [...trade.logs, logLine];
    if (armTrailing) {
      reEntryLogs.push(`Trailing SL armed at re-entry ₹${entryPrice} (trail: ${trade.reEntryTrailingPoints} pts)`);
    }

    return {

      ...trade, entryPrice, inPosition: true,

      ...(isScalp ? {
        targetPointsEnabled: false,
        minToHoldEnabled: true,
        minToHold: scalpingTargetPoints,
        minToHoldTrigger: scalpingTargetBuffer,
        minToHoldTrailing: false,
        minToHoldMode: "live" as const,
        minToHoldArmMode: "live" as const,
      } : {}),

      scalpKind: isScalp ? (logLine.includes("BURST SCALPING BUY") ? "burst" as const : logLine.includes("LABHESH SCALPING BUY") ? "labhesh" as const : logLine.includes("SURESH SCALPING BUY") ? "suresh" as const : logLine.includes("SUMESH SCALPING BUY") ? "sumesh" as const : logLine.includes("JUMPING SCALPING BUY") ? "jumping" as const : logLine.includes("TREND SCALPING BUY") ? "trend" as const : "reversal" as const) : undefined,

      entryTime: logLine.includes("at ") ? logLine.split("at ")[1] : undefined,
      entryCandleTime: lastCandleTimeMap[symbol] || lastStrategyCandleTime,
      entryTimestamp: Date.now(),

      logs: reEntryLogs,

      trailingTrailActive: armTrailing, trailingHighWatermark: armTrailing ? Number(entryPrice) : undefined,
      trailingSlHighWatermark: Number(entryPrice),
      trailingAfterTarget: armTrailing ? trade.reEntryTrailingPoints : trade.trailingAfterTarget,

      minTargetHighWatermark: undefined,
      minTargetLockedPrice: undefined,

      watchdogMaxGain: 0,
      watchdogArmedCheckpoint: undefined,

      reEntryExitPrice: undefined, reEntrySellTime: undefined, reEntryReason: undefined,
      pendingSkippedBuy: false, signalReEntryArmed: false,
      isReEntryCycle: isReEntry,

    };

  });

  // Reset candle extremes to entry price so stale low/high from the BUY candle
  // cannot trigger a false SL/Target before the next candle arrives.
  const ep = Number(entryPrice);
  if (Number.isFinite(ep)) {
    lastCandleLow[symbol] = ep;
    lastCandleHigh[symbol] = ep;
    lastCandleCloseMap[symbol] = ep;
  }

  // Mark buy timestamp — during grace period, LTP monitoring ignores stale candle low/high
  lastBuyTimestamp[symbol] = Date.now();

  // Track the candle time of this BUY so strategy exit signals on the same candle are blocked
  lastBuyCandleTime[symbol] = lastCandleTimeMap[symbol] || lastStrategyCandleTime;

  // Send real BUY order to broker (re-entry)
  if (matchedTrade) {
    sendBrokerOrder(symbol, getTradeQty(matchedTrade), "BUY");
  }

}



function clearReEntryState(symbol: string) {
  activeTrades = activeTrades.map((t) =>
    t.symbol === symbol && t.status === "ACTIVE"
      ? { ...t, reEntryExitPrice: undefined, reEntrySellTime: undefined, reEntryReason: undefined }
      : t
  );
}

function setPendingSkippedBuy(symbol: string, value: boolean) {
  waitingTrades = waitingTrades.map((t) =>
    t.symbol === symbol ? { ...t, pendingSkippedBuy: value } : t
  );
  activeTrades = activeTrades.map((t) =>
    t.symbol === symbol && t.status === "ACTIVE" ? { ...t, pendingSkippedBuy: value } : t
  );
}

let lastLoggedStrategyName = "";

function addLogToAllSymbols(log: string) {
  waitingTrades = waitingTrades.map((t) => ({ ...t, logs: [...t.logs, log] }));
  activeTrades = activeTrades.map((t) =>
    t.status === "ACTIVE" ? { ...t, logs: [...t.logs, log] } : t
  );
}

function addLogToWaiting(symbol: string, log: string) {

  waitingTrades = waitingTrades.map((t) =>

    t.symbol === symbol ? { ...t, logs: [...t.logs, log] } : t

  );

}



function addLogToActive(symbol: string, log: string) {

  activeTrades = activeTrades.map((t) =>

    t.symbol === symbol && t.status === "ACTIVE" ? { ...t, logs: [...t.logs, log] } : t

  );

}



function updateLastSellCandleTime(symbol: string, candleTime: string) {

  activeTrades = activeTrades.map((t) => {

    if (t.symbol !== symbol || t.status !== "ACTIVE") return t;

    return { ...t, lastSellCandleTime: candleTime };

  });

}



function activateTrailing(symbol: string, price: number, timeLabel: string) {

  activeTrades = activeTrades.map((t) => {

    if (t.symbol !== symbol || t.status !== "ACTIVE") return t;

    return {

      ...t, trailingTrailActive: true, trailingHighWatermark: price,

      logs: [...t.logs, `Trailing target armed at ₹${price.toFixed(2)} on ${timeLabel}`],

    };

  });

}



function updateHighWatermark(symbol: string, price: number) {

  activeTrades = activeTrades.map((t) => {

    if (t.symbol !== symbol || t.status !== "ACTIVE") return t;

    if (!t.trailingTrailActive) return t;

    if (t.trailingHighWatermark && price <= t.trailingHighWatermark) return t;

    return { ...t, trailingHighWatermark: price };

  });

}



function updateMinTargetHighWatermark(symbol: string, price: number) {

  activeTrades = activeTrades.map((t) => {

    if (t.symbol !== symbol || t.status !== "ACTIVE") return t;

    if (t.minTargetLockedPrice !== undefined) return t;

    if (t.minTargetHighWatermark && price <= t.minTargetHighWatermark) return t;

    return { ...t, minTargetHighWatermark: price };

  });

}



function lockMinTargetPrice(symbol: string, price: number) {

  activeTrades = activeTrades.map((t) => {

    if (t.symbol !== symbol || t.status !== "ACTIVE") return t;

    return { ...t, minTargetLockedPrice: price };

  });

}

function updateTrailingSlHighWatermark(symbol: string, price: number) {
  activeTrades = activeTrades.map((t) => {
    if (t.symbol !== symbol || t.status !== "ACTIVE" || !t.inPosition) return t;
    if (t.trailingSlHighWatermark && price <= t.trailingSlHighWatermark) return t;
    return { ...t, trailingSlHighWatermark: price };
  });
}

function updateWatchdogState(symbol: string, maxGain: number, armedCheckpoint?: number) {
  activeTrades = activeTrades.map((t) => {
    if (t.symbol !== symbol || t.status !== "ACTIVE" || !t.inPosition) return t;
    return {
      ...t,
      watchdogMaxGain: Math.max(t.watchdogMaxGain ?? 0, maxGain),
      ...(armedCheckpoint !== undefined ? { watchdogArmedCheckpoint: armedCheckpoint } : {}),
    };
  });
}



// ─── Strategy signal handling (from StrategyTimerProvider) ───



// eslint-disable-next-line @typescript-eslint/no-explicit-any
function handleStrategySignal(signal: any) {

  if (!signal) return;

  // Guard: ignore strategy signals from a previous day to prevent stale SELL/STOPLOSS/TARGET
  // from triggering false exits right after startup or auto-trigger BUY.
  // Only applies when lastCandleTime contains a date prefix (live mode). Backtest times (HH:MM:SS only) pass through.
  if (signal.lastCandleTime) {
    const hasDate = String(signal.lastCandleTime).includes("-");
    if (hasDate) {
      const todayStr = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10); // "YYYY-MM-DD" in IST
      if (!String(signal.lastCandleTime).startsWith(todayStr)) {
        console.log(`[trade-engine] Ignoring stale signal from previous day: ${signal.lastCandleTime} (${signal.signal})`);
        return;
      }
    }
  }

  // Auto-detect history readiness from candles in the signal payload
  const candlesInSignal = Array.isArray(signal.candles) ? signal.candles : [];
  if (signal.symbol && candlesInSignal.length >= 10) {
    if (symbolHistoryStatus[signal.symbol]?.status !== "ready") {
      console.log(`[trade-engine] Symbol ${signal.symbol} history detected in signal (${candlesInSignal.length} candles). Marking as ready.`);
      symbolHistoryStatus[signal.symbol] = { status: "ready", candleCount: candlesInSignal.length };
      symbolsWithFirstSignal.add(signal.symbol);
    }
  }

  // Mark symbol as initialized only when:
  // 1. Its candle time is current (within 5 min of lastStrategyCandleTime)
  // 2. History fetch status is "ready" (not "loading" or "failed")
  if (signal.symbol && signal.signal) {
    const sigMin = toMinutes(signal.lastCandleTime);
    const refMin = toMinutes(lastStrategyCandleTime);
    const isCurrent = refMin < 0 || sigMin < 0 || (refMin - sigMin) <= 5;
    const histStatus = symbolHistoryStatus[signal.symbol];
    const historyOk = histStatus?.status === "ready";
    if (isCurrent && historyOk) {
      symbolsWithFirstSignal.add(signal.symbol);
    }
  }

  const signalSymbol = signal.symbol;
  const isBound = Boolean(signalSymbol && niftySignalBinding[signalSymbol]);

  // For bound symbols, signal.candles contains index candles (~25,000+), NOT option candles.
  // Therefore, bound symbols must NEVER fall back to signal.candles for their execution price!
  let latestClose = signal.close;
  if (!isBound && latestClose == null) {
    latestClose = signal.candles?.[signal.candles.length - 1]?.close;
  } else if (isBound && latestClose == null) {
    latestClose = lastCandleCloseMap[signalSymbol] ?? latestKnownLtp[signalSymbol];
  }

  // Sanity check: Bound option trades must never execute at index prices (> 5000)
  if (isBound && Number.isFinite(Number(latestClose)) && Number(latestClose) > 5000) {
    console.error(`[trade-engine] Rejected leaked index price ₹${latestClose} for bound symbol ${signalSymbol}`);
    latestClose = lastCandleCloseMap[signalSymbol] ?? latestKnownLtp[signalSymbol];
    if (Number(latestClose) > 5000) latestClose = undefined;
  }

  const lastCandle = signal.candles?.[signal.candles.length - 1];

  if (signalSymbol) {
    // Bound symbols skip this — their stamped close is live LTP, not a candle
    // close. Their lastCandleCloseMap is frozen once per FAKE candle minute in
    // the tick loop so candle-close exit modes see a true close.
    if (!niftySignalBinding[signalSymbol] && Number.isFinite(Number(latestClose))) lastCandleCloseMap[signalSymbol] = Number(latestClose);
    const h = Number(signal.high ?? lastCandle?.high);
    const l = Number(signal.low ?? lastCandle?.low);
    if (Number.isFinite(h)) lastCandleHigh[signalSymbol] = h;
    if (Number.isFinite(l)) lastCandleLow[signalSymbol] = l;
    if (typeof signal.trending === "boolean") lastUpwards[signalSymbol] = signal.trending;
  }

  const activeForSymbol = activeTrades.find((t) => t.symbol === signalSymbol && t.status === "ACTIVE");

  const hasWaitingTrade = waitingTrades.some((t) => t.symbol === signalSymbol);

  const waitingForBuy = (!activeForSymbol || !activeForSymbol.inPosition) && (hasWaitingTrade || Boolean(activeForSymbol));

  const waitingForSell = Boolean(activeForSymbol && activeForSymbol.inPosition);



  const candleTime = signal.lastCandleTime || signal.candles?.[signal.candles.length - 1]?.time;

  if (candleTime) {

    lastStrategyCandleTime = candleTime;
    if (signalSymbol) lastCandleTimeMap[signalSymbol] = candleTime;

  }

  // AI Guard — combined analysis once per new candle per symbol (only for symbols with AI toggle ON)
  if (isAiGuardActive() && signalSymbol && aiSymbolEnabled[signalSymbol] === true && candleTime && candleTime !== lastAiCandleTime[signalSymbol]) {
    lastAiCandleTime[signalSymbol] = candleTime;
    const settings = getAiGuardSettings();
    const activeTrade = activeTrades.find((t) => t.symbol === signalSymbol && t.status === "ACTIVE");
    const tradeContext: { entryPrice?: string; ltp?: number; pnl?: number; signal?: string } = {};
    if (activeTrade) {
      tradeContext.entryPrice = activeTrade.entryPrice;
      tradeContext.pnl = activeTrade.pnl;
    }
    tradeContext.signal = signal.signal;
    fetch(`${STRATEGY_URL}/chart-history`)
      .then((r) => r.json())
      .then((historyData) => {
        const histKey = niftySignalBinding[signalSymbol] ?? signalSymbol;
        const allCandles = Array.isArray(historyData?.[histKey]) ? historyData[histKey] : [];
        // chart-history returns the tail of ALL stored history — in backtests the
        // full day may be pre-seeded, so the "last" candles can be AFTER the signal's
        // candle. Cut at candleTime so the AI only sees what existed at signal time.
        // In live mode this is a no-op (history end == current candle).
        const curMin = toMinutes(candleTime);
        const candles = curMin < 0 ? allCandles : allCandles.filter((c: any) => {
          const m = toMinutes(c?.time);
          return m < 0 || m <= curMin;
        });
        if (candles.length === 0) {
          addAiLog(`[ai-guard] No chart-history for ${signalSymbol} up to ${candleTime}, skipping`);
          return null;
        }
        // Auto-detect history readiness from chart-history response
        if (symbolHistoryStatus[signalSymbol]?.status !== "ready") {
          console.log(`[trade-engine] Symbol ${signalSymbol} history detected in chart-history (${candles.length} candles). Marking as ready.`);
          symbolHistoryStatus[signalSymbol] = { status: "ready", candleCount: candles.length };
          symbolsWithFirstSignal.add(signalSymbol);
        }
        addAiLog(`[ai-guard] ${signalSymbol}: ${candles.length} candles up to ${candleTime} (of ${allCandles.length} in history), using last ${Math.min(candles.length, settings.candlesCount)}`);
        return analyzeMarketRegime(signalSymbol, candles, tradeContext);
      })
      .catch((e) => {
        addAiErrorLog(`[ai-guard] chart-history fetch failed for ${signalSymbol}: ${String(e)}`);
        return { marketRegime: "UNKNOWN", blockEntry: true, suggestExit: false, confidence: 0, reason: `Chart history fetch failed (treated as sideways for protection)` };
      })
      .then((result) => {
        if (!result) return;
        lastAiResult[signalSymbol] = result;
        if (result.marketRegime === "UNKNOWN") {
          addAiErrorLog(`[ai-guard] ${signalSymbol} regime: UNKNOWN (treated as sideways for protection) — ${result.reason}`);
        } else {
          addAiLog(`[ai-guard] ${signalSymbol} regime: ${result.marketRegime} (blockEntry: ${result.blockEntry}, confidence: ${result.confidence}) — ${result.reason}`);
        }
        const now = new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false });

        // Always update AI suggestions list for both waiting and active trades
        // This ensures the UI message bubble is always current and visible for all regimes
        const matchingWaiting = waitingTrades.find((t) => t.symbol === signalSymbol);
        const matchingActive = activeTrades.find((t) => t.symbol === signalSymbol && t.status === "ACTIVE");

        if (matchingWaiting) {
          upsertWaitingAiSuggestion(signalSymbol, pendingBuyBuffer[signalSymbol] ? "ENTRY_BLOCKED" : "REGIME_CAUTION");
        }

        if (matchingActive) {
          for (let i = aiSuggestions.length - 1; i >= 0; i--) {
            if (aiSuggestions[i].symbol === signalSymbol && aiSuggestions[i].type === "EXIT_SUGGESTED") {
              aiSuggestions.splice(i, 1);
            }
          }
          aiSuggestions.push({
            symbol: signalSymbol,
            type: "EXIT_SUGGESTED",
            marketRegime: result.marketRegime,
            confidence: result.confidence,
            reason: result.reason,
            timestamp: now,
            dismissed: false,
          });
        }

        // EntryGuard — block BUY if sideways/reversing
        // Drop stale buffered signals whose guard has been toggled off
        const staleBuffered = pendingBuyBuffer[signalSymbol];
        if (staleBuffered && (staleBuffered.signalType === "BUY" ? !settings.entryGuardEnabled : !settings.reEntryGuardEnabled)) {
          delete pendingBuyBuffer[signalSymbol];
          addAiLog(`[ai-guard] Dropped stale buffered ${staleBuffered.signalType} for ${signalSymbol} — its guard is disabled`);
        }
        if ((settings.entryGuardEnabled || settings.reEntryGuardEnabled) && result.blockEntry) {
          // If there's a buffered BUY, increment its candle count
          const buffered = pendingBuyBuffer[signalSymbol];
          if (buffered) {
            buffered.candlesElapsed++;
            if (buffered.candlesElapsed >= settings.entryBufferMaxCandles) {
              // Buffer expired — AI never confirmed upwards within 5 candles
              delete pendingBuyBuffer[signalSymbol];
              upsertWaitingAiSuggestion(signalSymbol, "REGIME_CAUTION");
              const expireLog = `BUY buffer expired after ${settings.entryBufferMaxCandles} candles — AI never confirmed upwards at ${now}`;
              if (waitingTrades.find((t) => t.symbol === signalSymbol)) { addLogToWaiting(signalSymbol, expireLog); }
              else if (activeTrades.find((t) => t.symbol === signalSymbol)) { addLogToActive(signalSymbol, expireLog); }
              addAiLog(`[ai-guard] BUY buffer expired for ${signalSymbol} after ${settings.entryBufferMaxCandles} candles`);
            } else {
              const isAiErr = result.marketRegime === "UNKNOWN";
              const waitLog = isAiErr
                ? `BUY buffer waiting — AI error (${result.reason}) treated as Sideways for protection — candle ${buffered.candlesElapsed}/${settings.entryBufferMaxCandles} at ${now}`
                : `BUY buffer waiting — AI still sideways (${result.reason}, ${result.confidence}%) — candle ${buffered.candlesElapsed}/${settings.entryBufferMaxCandles} at ${now}`;
              if (waitingTrades.find((t) => t.symbol === signalSymbol)) { addLogToWaiting(signalSymbol, waitLog); }
              else if (activeTrades.find((t) => t.symbol === signalSymbol)) { addLogToActive(signalSymbol, waitLog); }
              addAiLog(`[ai-guard] BUY buffer waiting for ${signalSymbol}: candle ${buffered.candlesElapsed}/${settings.entryBufferMaxCandles}`);
            }
          }

          const isAiErr = result.marketRegime === "UNKNOWN";
          const blockedLogReason = isAiErr ? `AI error (${result.reason}) treated as Sideways for protection` : result.reason;
          addAiLog(`[ai-guard] Entry blocked for ${signalSymbol}: ${blockedLogReason} (${result.confidence}%)`);
        } else if ((settings.entryGuardEnabled || settings.reEntryGuardEnabled) && !result.blockEntry) {
          // AI says upwards — if there's a buffered BUY, fire it now
          const buffered = pendingBuyBuffer[signalSymbol];
          if (buffered) {
            const currentClose = isBound
              ? (lastCandleCloseMap[signalSymbol] ?? latestKnownLtp[signalSymbol])
              : (lastCandleCloseMap[signalSymbol] ?? latestClose);
            const entryPrice = String(currentClose ?? "");
            if (isBound && (!Number.isFinite(Number(entryPrice)) || Number(entryPrice) <= 0 || Number(entryPrice) > 5000)) {
              addAiLog(`[ai-guard] Buffered BUY fire deferred for ${signalSymbol}: waiting for valid option LTP (got ₹${entryPrice})`);
              return;
            }
            const fireLog = `BUY fired from buffer at ₹${entryPrice} — AI confirmed upwards (${result.marketRegime}, ${result.confidence}%) after ${buffered.candlesElapsed} candle(s) at ${now}`;
            const matchingTrade = waitingTrades.find((t) => t.symbol === signalSymbol);
            const activeTrade2 = activeTrades.find((t) => t.symbol === signalSymbol && t.status === "ACTIVE");
            if (matchingTrade) {
              activateWaitingTrade(signalSymbol, entryPrice, fireLog);
            } else if (activeTrade2 && !activeTrade2.inPosition) {
              updateActiveTradeBuy(signalSymbol, entryPrice, fireLog);
            }
            aiBufferedEntryWatch[signalSymbol] = Date.now();
            delete pendingBuyBuffer[signalSymbol];
            clearWaitingAiSuggestion(signalSymbol);
            setPendingSkippedBuy(signalSymbol, false);
            addAiLog(`[ai-guard] Buffered BUY fired for ${signalSymbol}: upwards confirmed after ${buffered.candlesElapsed} candle(s)`);
          }
        }

        // Exit Guard — suggest or auto-execute exit
        if (result.suggestExit && activeTrade && !activeTrade.inPosition && pendingSidewaysExits[signalSymbol]) {
          delete pendingSidewaysExits[signalSymbol];
        }
        if (result.suggestExit && activeTrade && activeTrade.inPosition) {
          if (settings.autoExitEnabled) {
            // SIDEWAYS/CHOPPY require N consecutive-candle confirmation before exiting; DOWNWARDS/REVERSING exit immediately
            if (result.marketRegime === "SIDEWAYS" || result.marketRegime === "CHOPPY") {
              const exitBuffer = Math.max(1, settings.exitBufferCandles ?? 3);
              const seen = (pendingSidewaysExits[signalSymbol] || 0) + 1;
              if (seen >= exitBuffer) {
                // Nth consecutive sideways candle — exit now
                completeCycleWithoutExit(
                  activeTrade.symbol,
                  String(latestClose ?? ""),
                  `AI Guard auto-exit: Sideways confirmed over ${seen} candles (${result.reason}, ${result.confidence}%) at ${now}`
                );
                updateLastSellCandleTime(activeTrade.symbol, signal.lastCandleTime ?? "");
                addAiLog(`[ai-guard] Auto-exit executed for ${signalSymbol}: sideways confirmed over ${seen} candles (${result.reason}, ${result.confidence}%)`);
                delete pendingSidewaysExits[signalSymbol];
              } else {
                // Sideways candle X/N — keep waiting for confirmation
                pendingSidewaysExits[signalSymbol] = seen;
                addLogToActive(signalSymbol, `AI detected SIDEWAYS — waiting for confirmation (candle ${seen}/${exitBuffer}) at ${now}`);
                addAiLog(`[ai-guard] Sideways detected for ${signalSymbol}, candle ${seen}/${exitBuffer} — waiting for confirmation`);
              }
            } else {
              // DOWNWARDS / REVERSING — exit immediately
              completeCycleWithoutExit(
                activeTrade.symbol,
                String(latestClose ?? ""),
                `AI Guard auto-exit: ${result.reason} (${result.confidence}%) at ${now}`
              );
              updateLastSellCandleTime(activeTrade.symbol, signal.lastCandleTime ?? "");
              addAiLog(`[ai-guard] Auto-exit executed for ${signalSymbol}: ${result.reason} (${result.confidence}%)`);
              delete pendingSidewaysExits[signalSymbol];
            }
          } else {
            addAiLog(`[ai-guard] Exit suggested for ${signalSymbol}: ${result.reason} (${result.confidence}%)`);
          }
        }

        // Clear sideways pending if AI no longer suggests exit (e.g. UPWARDS)
        if (!result.suggestExit && pendingSidewaysExits[signalSymbol]) {
          addLogToActive(signalSymbol, `AI no longer sideways — sideways pending cancelled at ${now}`);
          addAiLog(`[ai-guard] ${signalSymbol} no longer sideways, clearing pending sideways exit`);
          delete pendingSidewaysExits[signalSymbol];
        }
      }).catch((e) => {
        addAiErrorLog("[ai-guard] Analysis error: " + String(e));
      });
  }



  // Auto-sell cutoff — only if enabled, use server system time against configured cutoff time
  if (autoCutoffEnabled) {
    const cutoffMinutes = toMinutes12h(`${autoCutoffHours}:${autoCutoffMinutes}`, autoCutoffAmpm);
    const sysNow = new Date();
    const sysMinutes = sysNow.getHours() * 60 + sysNow.getMinutes();
    const sysTimeStr = `${String(sysNow.getHours()).padStart(2, "0")}:${String(sysNow.getMinutes()).padStart(2, "0")}`;

    if (cutoffMinutes >= 0 && sysMinutes >= cutoffMinutes && activeForSymbol && activeForSymbol.inPosition) {
      completeActiveTrade(
        activeForSymbol.symbol,
        String(latestClose ?? ""),
        `AUTO SELL triggered post ${autoCutoffHours}:${autoCutoffMinutes} ${autoCutoffAmpm.toUpperCase()} cut-off at ₹${String(latestClose ?? "")} (sys ${sysTimeStr})`
      );

      updateLastSellCandleTime(activeForSymbol.symbol, signal.lastCandleTime ?? sysTimeStr);
      return;
    }
  }



  // STOPLOSS signal

  if (signal.signal === "STOPLOSS") {

    const signalKey = signal.signal + "-" + signal.lastCandleTime;

    if (signalKey === lastHandledSignalKey[signalSymbol]) return;

    if (!activeForSymbol || !activeForSymbol.inPosition) return;

    // Block strategy exit signals on the same candle as entry or within 5s grace period
    if (lastBuyCandleTime[signalSymbol] && signal.lastCandleTime === lastBuyCandleTime[signalSymbol]) return;
    if (lastBuyTimestamp[signalSymbol] && (Date.now() - lastBuyTimestamp[signalSymbol]) < BUY_GRACE_PERIOD_MS) return;
    // Block exit signals from candles strictly older than entry candle (persisted guard — survives restart)
    // Bounded to 4h so a next-session signal (e.g. entry 15:29, signal 09:15 next day) is never misclassified as stale
    if (activeForSymbol.entryCandleTime) {
      const entryMin = toMinutes(activeForSymbol.entryCandleTime);
      const signalMin = toMinutes(signal.lastCandleTime);
      const gap = entryMin - signalMin;
      if (entryMin >= 0 && signalMin >= 0 && gap > 0 && gap <= 240) return;
    }
    if (activeForSymbol.entryTimestamp && (Date.now() - activeForSymbol.entryTimestamp) < BUY_GRACE_PERIOD_MS) return;

    completeCycleWithoutExit(activeForSymbol.symbol, String(latestClose ?? ""), "STOPLOSS hit for ₹" + String(latestClose ?? "") + " at " + fmtTime(signal.lastCandleTime));

    lastHandledSignalKey[signalSymbol] = signalKey;

    return;

  }



  // TARGET signal

  if (signal.signal === "TARGET") {

    const signalKey = signal.signal + "-" + signal.lastCandleTime;

    if (signalKey === lastHandledSignalKey[signalSymbol]) return;

    if (!activeForSymbol || !activeForSymbol.inPosition) return;

    // Block strategy exit signals on the same candle as entry or within 5s grace period
    if (lastBuyCandleTime[signalSymbol] && signal.lastCandleTime === lastBuyCandleTime[signalSymbol]) return;
    if (lastBuyTimestamp[signalSymbol] && (Date.now() - lastBuyTimestamp[signalSymbol]) < BUY_GRACE_PERIOD_MS) return;
    // Block exit signals from candles strictly older than entry candle (persisted guard — survives restart)
    // Bounded to 4h so a next-session signal (e.g. entry 15:29, signal 09:15 next day) is never misclassified as stale
    if (activeForSymbol.entryCandleTime) {
      const entryMin = toMinutes(activeForSymbol.entryCandleTime);
      const signalMin = toMinutes(signal.lastCandleTime);
      const gap = entryMin - signalMin;
      if (entryMin >= 0 && signalMin >= 0 && gap > 0 && gap <= 240) return;
    }
    if (activeForSymbol.entryTimestamp && (Date.now() - activeForSymbol.entryTimestamp) < BUY_GRACE_PERIOD_MS) return;

    if (activeForSymbol.trailingAfterTargetEnabled && activeForSymbol.trailingAfterTarget > 0) {

      lastHandledSignalKey[signalSymbol] = signalKey;

      return;

    }

    completeCycleWithoutExit(activeForSymbol.symbol, String(latestClose ?? ""), "TARGET hit for ₹" + String(latestClose ?? "") + " at " + fmtTime(signal.lastCandleTime));

    lastHandledSignalKey[signalSymbol] = signalKey;

    return;

  }



  // SELL signal

  if (signal.signal === "SELL") {

    const signalKey = signal.signal + "-" + signal.lastCandleTime;

    if (signalKey === lastHandledSignalKey[signalSymbol]) return;

    if (waitingForBuy) return;

    if (!activeForSymbol || !activeForSymbol.inPosition) return;

    // Block strategy exit signals on the same candle as entry or within 5s grace period
    if (lastBuyCandleTime[signalSymbol] && signal.lastCandleTime === lastBuyCandleTime[signalSymbol]) return;
    if (lastBuyTimestamp[signalSymbol] && (Date.now() - lastBuyTimestamp[signalSymbol]) < BUY_GRACE_PERIOD_MS) return;
    // Block exit signals from candles strictly older than entry candle (persisted guard — survives restart)
    // Bounded to 4h so a next-session signal (e.g. entry 15:29, signal 09:15 next day) is never misclassified as stale
    if (activeForSymbol.entryCandleTime) {
      const entryMin = toMinutes(activeForSymbol.entryCandleTime);
      const signalMin = toMinutes(signal.lastCandleTime);
      const gap = entryMin - signalMin;
      if (entryMin >= 0 && signalMin >= 0 && gap > 0 && gap <= 240) return;
    }
    if (activeForSymbol.entryTimestamp && (Date.now() - activeForSymbol.entryTimestamp) < BUY_GRACE_PERIOD_MS) return;

    completeCycleWithoutExit(activeForSymbol.symbol, String(latestClose ?? ""), "SELL triggered for ₹" + String(latestClose ?? "") + " at " + fmtTime(signal.lastCandleTime));

    updateLastSellCandleTime(activeForSymbol.symbol, signal.lastCandleTime);

    lastHandledSignalKey[signalSymbol] = signalKey;

    return;

  }



  // REEXIT signal — respects signal re-exit for trades entered via REENTER

  if (signal.signal === "REEXIT") {

    const signalKey = signal.signal + "-" + signal.lastCandleTime;

    if (signalKey === lastHandledSignalKey[signalSymbol]) return;

    if (waitingForBuy) return;

    if (!activeForSymbol || !activeForSymbol.inPosition) return;

    if (!activeForSymbol.isReEntryCycle) return;

    // Block strategy exit signals on the same candle as entry or within 5s grace period
    if (lastBuyCandleTime[signalSymbol] && signal.lastCandleTime === lastBuyCandleTime[signalSymbol]) return;
    if (lastBuyTimestamp[signalSymbol] && (Date.now() - lastBuyTimestamp[signalSymbol]) < BUY_GRACE_PERIOD_MS) return;
    // Block exit signals from candles strictly older than entry candle (persisted guard — survives restart)
    // Bounded to 4h so a next-session signal (e.g. entry 15:29, signal 09:15 next day) is never misclassified as stale
    if (activeForSymbol.entryCandleTime) {
      const entryMin = toMinutes(activeForSymbol.entryCandleTime);
      const signalMin = toMinutes(signal.lastCandleTime);
      const gap = entryMin - signalMin;
      if (entryMin >= 0 && signalMin >= 0 && gap > 0 && gap <= 240) return;
    }
    if (activeForSymbol.entryTimestamp && (Date.now() - activeForSymbol.entryTimestamp) < BUY_GRACE_PERIOD_MS) return;

    setPendingSkippedBuy(signalSymbol, false);

    completeCycleWithoutExit(activeForSymbol.symbol, String(latestClose ?? ""), "REEXIT triggered for ₹" + String(latestClose ?? "") + " at " + fmtTime(signal.lastCandleTime));

    updateLastSellCandleTime(activeForSymbol.symbol, signal.lastCandleTime);

    lastHandledSignalKey[signalSymbol] = signalKey;

    return;

  }



  // WAIT signal

  if (signal.signal === "WAIT") {

    const signalKey = signal.signal + "-" + signal.lastCandleTime;

    if (signalKey === lastHandledSignalKey[signalSymbol]) return;

    lastHandledSignalKey[signalSymbol] = signalKey;

    return;

  }



  // BUY signal

  if (signal.signal === "BUY" || signal.signal === "BOOMBUY") {

    const signalKey = signal.signal + "-" + signal.lastCandleTime;

    if (signalKey === lastHandledSignalKey[signalSymbol]) return;

    if (waitingForSell) return;



    const matchingTrade = waitingTrades.find((t) => t.symbol === signal.symbol);

    // Candle size check for Wait Strategy (buyOverride)

    const candles = signal.candles;

    const prevCandle = Array.isArray(candles) && candles.length > 0 ? candles[candles.length - 1] : null;

    const candleSize = prevCandle ? Math.abs(Number(prevCandle.close) - Number(prevCandle.open)) : 0;



    // Time range check

    const tradeForRange = matchingTrade ?? (activeForSymbol && !activeForSymbol.inPosition ? activeForSymbol : null);

    if (tradeForRange && tradeForRange.rangeEnabled) {

      const rangeStart = toMinutes12h(tradeForRange.timeFrom, tradeForRange.timeFromAmpm);

      const rangeEnd = toMinutes12h(tradeForRange.timeTo, tradeForRange.timeToAmpm);

      const cMin = toMinutes(signal.lastCandleTime);

      if (cMin >= 0 && (cMin < rangeStart || cMin > rangeEnd)) {

        const skippedLog = `${signal.signal} skipped – outside time range (${tradeForRange.timeFrom} ${tradeForRange.timeFromAmpm} – ${tradeForRange.timeTo} ${tradeForRange.timeToAmpm}) for ₹${latestClose ?? ""} at ${fmtTime(signal.lastCandleTime)}`;

        if (matchingTrade) { addLogToWaiting(matchingTrade.symbol, skippedLog); }

        else if (activeForSymbol && !activeForSymbol.inPosition) { addLogToActive(activeForSymbol.symbol, skippedLog); }

        lastHandledSignalKey[signalSymbol] = signalKey;

        return;

      }

    }



    // Wait-after-SELL check

    const tradeForWaitCheck = matchingTrade ?? (activeForSymbol && !activeForSymbol.inPosition ? activeForSymbol : null);

    if (tradeForWaitCheck && tradeForWaitCheck.waitAfterSellEnabled && activeForSymbol?.lastSellCandleTime) {

      const lastSellMin = toMinutes(activeForSymbol.lastSellCandleTime);

      const currentMin = toMinutes(signal.lastCandleTime);

      if (lastSellMin >= 0 && currentMin >= 0) {

        const candlesPassed = currentMin - lastSellMin;

        if (candlesPassed < tradeForWaitCheck.waitAfterSellCandles) {

          const waitLog = `${signal.signal} skipped – waiting ${tradeForWaitCheck.waitAfterSellCandles} candles after SELL (${candlesPassed} passed) at ${fmtTime(signal.lastCandleTime)}`;

          if (matchingTrade) { addLogToWaiting(matchingTrade.symbol, waitLog); }

          else if (activeForSymbol && !activeForSymbol.inPosition) { addLogToActive(activeForSymbol.symbol, waitLog); }

          lastHandledSignalKey[signalSymbol] = signalKey;

          return;

        }

      }

    }



    // buyOverride check

    const overrideValue = matchingTrade?.buyOverride ?? activeForSymbol?.buyOverride;

    if (overrideValue != null && overrideValue > 0 && candleSize >= overrideValue) {

      const ignoredLog = `${signal.signal} ignored – candle size ${candleSize.toFixed(2)} >= buyOverride ${overrideValue} at ${fmtTime(signal.lastCandleTime)} (waiting for REENTER signal)`;

      if (matchingTrade) { addLogToWaiting(matchingTrade.symbol, ignoredLog); }

      else if (activeForSymbol && !activeForSymbol.inPosition) { addLogToActive(activeForSymbol.symbol, ignoredLog); }

      setPendingSkippedBuy(signalSymbol, true);

      lastHandledSignalKey[signalSymbol] = signalKey;

      return;

    }



    // AI Guard EntryGuard — check if AI blocked entry for this symbol
    const aiResult = lastAiResult[signalSymbol];
    const aiSettings = getAiGuardSettings();
    if (aiSettings.entryGuardEnabled && aiResult && (aiResult.blockEntry || aiResult.marketRegime === "UNKNOWN") && signal.signal !== "BOOMBUY") {
      const isAiErr = aiResult.marketRegime === "UNKNOWN";
      const errPrefix = isAiErr ? `AI error (${aiResult.reason}) treated as Sideways for protection` : `${aiResult.reason} (${aiResult.confidence}%)`;
      if (aiSettings.entryBufferMaxCandles > 0) {
        // Buffer the BUY instead of permanently blocking — wait up to N candles for upwards
        pendingBuyBuffer[signalSymbol] = {
          signalType: "BUY",
          bufferedCandleTime: candleTime ?? "",
          candlesElapsed: 0,
          originalSignal: signal,
        };
        upsertWaitingAiSuggestion(signalSymbol, "ENTRY_BLOCKED");
        const blockedLog = `BUY buffered by AI Guard — ${errPrefix} at ${fmtTime(signal.lastCandleTime)} (waiting for upwards, up to ${aiSettings.entryBufferMaxCandles} candles)`;
        if (matchingTrade) { addLogToWaiting(matchingTrade.symbol, blockedLog); }
        else if (activeForSymbol && !activeForSymbol.inPosition) { addLogToActive(activeForSymbol.symbol, blockedLog); }
        addAiLog(`[ai-guard] BUY buffered for ${signalSymbol}: ${errPrefix}`);
      } else {
        upsertWaitingAiSuggestion(signalSymbol, "ENTRY_BLOCKED");
        const blockedLog = `BUY blocked by AI Guard — ${errPrefix} at ${fmtTime(signal.lastCandleTime)}`;
        if (matchingTrade) { addLogToWaiting(matchingTrade.symbol, blockedLog); }
        else if (activeForSymbol && !activeForSymbol.inPosition) { addLogToActive(activeForSymbol.symbol, blockedLog); }
        addAiLog(`[ai-guard] BUY blocked for ${signalSymbol}: ${errPrefix}`);
      }
      lastHandledSignalKey[signalSymbol] = signalKey;
      return;
    }

    // Defense-in-depth: if price is missing or still an index price for bound symbol, reject entry
    if (isBound && (!Number.isFinite(Number(latestClose)) || Number(latestClose) <= 0 || Number(latestClose) > 5000)) {
      console.error(`[trade-engine] BUY blocked for bound option ${signalSymbol}: invalid price ₹${latestClose} (index price detected). Waiting for real option LTP.`);
      if (matchingTrade) addLogToWaiting(matchingTrade.symbol, `BUY blocked — real option LTP not available (index price ₹${latestClose} rejected)`);
      else if (activeForSymbol) addLogToActive(activeForSymbol.symbol, `BUY blocked — real option LTP not available (index price ₹${latestClose} rejected)`);
      return;
    }

    if (matchingTrade) {

      activateWaitingTrade(matchingTrade.symbol, String(latestClose ?? ""), `${signal.signal} triggered for ₹ ` + String(latestClose ?? "") + " at " + fmtTime(signal.lastCandleTime));

    } else if (activeForSymbol && !activeForSymbol.inPosition) {

      updateActiveTradeBuy(activeForSymbol.symbol, String(latestClose ?? ""), `${signal.signal} triggered for ₹ ` + String(latestClose ?? "") + " at " + fmtTime(signal.lastCandleTime));

    }

    // Clear buffer and pending skipped buy on successful entry
    delete pendingBuyBuffer[signalSymbol];
    clearWaitingAiSuggestion(signalSymbol);
    setPendingSkippedBuy(signalSymbol, false);

    lastHandledSignalKey[signalSymbol] = signalKey;

  }



  // REENTER signal

  if (signal.signal === "REENTER") {

    const signalKey = signal.signal + "-" + signal.lastCandleTime;

    if (signalKey === lastHandledSignalKey[signalSymbol]) return;

    if (waitingForSell) return;

    const reenterTrade = waitingTrades.find((t) => t.symbol === signalSymbol)
      ?? (activeForSymbol && !activeForSymbol.inPosition ? activeForSymbol : null);

    if (!reenterTrade) return;

    // Silently drop REENTER if neither signal re-entry nor pendingSkippedBuy is relevant
    const reHasPendingSkip = reenterTrade.pendingSkippedBuy === true;
    const reHasSignalReEntry = ("signalReEntryArmed" in reenterTrade) && (reenterTrade as ActiveTrade).signalReEntryArmed === true && (reenterTrade as ActiveTrade).signalReEntryEnabled;
    if (!reHasPendingSkip && !reHasSignalReEntry) {
      lastHandledSignalKey[signalSymbol] = signal.signal + "-" + signal.lastCandleTime;
      return;
    }

    const hasPendingSkip = reenterTrade.pendingSkippedBuy === true;
    const hasSignalReEntry = ("signalReEntryArmed" in reenterTrade) && (reenterTrade as ActiveTrade).signalReEntryArmed === true && (reenterTrade as ActiveTrade).signalReEntryEnabled;

    // Apply guards if they are enabled on the trade
    const reCandles = signal.candles;
    const rePrevCandle = Array.isArray(reCandles) && reCandles.length > 0 ? reCandles[reCandles.length - 1] : null;
    const reCandleSize = rePrevCandle ? Math.abs(Number(rePrevCandle.close) - Number(rePrevCandle.open)) : 0;

    // Time range guard
    if (reenterTrade.rangeEnabled) {
      const rangeStart = toMinutes12h(reenterTrade.timeFrom, reenterTrade.timeFromAmpm);
      const rangeEnd = toMinutes12h(reenterTrade.timeTo, reenterTrade.timeToAmpm);
      const cMin = toMinutes(signal.lastCandleTime);
      if (cMin >= 0 && (cMin < rangeStart || cMin > rangeEnd)) {
        const skipLog = `REENTER skipped – outside time range at ${fmtTime(signal.lastCandleTime)}`;
        if (waitingTrades.find((t) => t.symbol === signalSymbol)) { addLogToWaiting(signalSymbol, skipLog); } else { addLogToActive(signalSymbol, skipLog); }
        lastHandledSignalKey[signalSymbol] = signalKey;
        return;
      }
    }

    // Wait-after-sell guard
    if (reenterTrade.waitAfterSellEnabled && activeForSymbol?.lastSellCandleTime) {
      const lastSellMin = toMinutes(activeForSymbol.lastSellCandleTime);
      const currentMin = toMinutes(signal.lastCandleTime);
      if (lastSellMin >= 0 && currentMin >= 0 && (currentMin - lastSellMin) < reenterTrade.waitAfterSellCandles) {
        const waitLog = `REENTER skipped – waiting ${reenterTrade.waitAfterSellCandles} candles after SELL at ${fmtTime(signal.lastCandleTime)}`;
        if (waitingTrades.find((t) => t.symbol === signalSymbol)) { addLogToWaiting(signalSymbol, waitLog); } else { addLogToActive(signalSymbol, waitLog); }
        lastHandledSignalKey[signalSymbol] = signalKey;
        return;
      }
    }

    // Candle size guard
    const reOverrideValue = reenterTrade.buyOverride;
    if (reOverrideValue != null && reOverrideValue > 0 && reCandleSize >= reOverrideValue) {
      const sizeLog = `REENTER skipped – candle size ${reCandleSize.toFixed(2)} >= ${reOverrideValue} at ${fmtTime(signal.lastCandleTime)}`;
      if (waitingTrades.find((t) => t.symbol === signalSymbol)) { addLogToWaiting(signalSymbol, sizeLog); } else { addLogToActive(signalSymbol, sizeLog); }
      lastHandledSignalKey[signalSymbol] = signalKey;
      return;
    }

    // AI Guard EntryGuard for REENTER — same buffering logic as BUY
    const reAiResult = lastAiResult[signalSymbol];
    const reAiSettings = getAiGuardSettings();
    if (reAiSettings.reEntryGuardEnabled && reAiResult && (reAiResult.blockEntry || reAiResult.marketRegime === "UNKNOWN")) {
      const isAiErr = reAiResult.marketRegime === "UNKNOWN";
      const errPrefix = isAiErr ? `AI error (${reAiResult.reason}) treated as Sideways for protection` : `${reAiResult.reason} (${reAiResult.confidence}%)`;
      if (reAiSettings.entryBufferMaxCandles > 0) {
        pendingBuyBuffer[signalSymbol] = {
          signalType: "REENTER",
          bufferedCandleTime: candleTime ?? "",
          candlesElapsed: 0,
          originalSignal: signal,
        };
        upsertWaitingAiSuggestion(signalSymbol, "ENTRY_BLOCKED");
        const blockedLog = `REENTER buffered by AI Re-Entry Guard — ${errPrefix} at ${fmtTime(signal.lastCandleTime)} (waiting for upwards, up to ${reAiSettings.entryBufferMaxCandles} candles)`;
        if (waitingTrades.find((t) => t.symbol === signalSymbol)) { addLogToWaiting(signalSymbol, blockedLog); }
        else { addLogToActive(signalSymbol, blockedLog); }
        addAiLog(`[ai-guard] REENTER buffered for ${signalSymbol}: ${errPrefix}`);
      } else {
        upsertWaitingAiSuggestion(signalSymbol, "ENTRY_BLOCKED");
        const blockedLog = `REENTER blocked by AI Re-Entry Guard — ${errPrefix} at ${fmtTime(signal.lastCandleTime)}`;
        if (waitingTrades.find((t) => t.symbol === signalSymbol)) { addLogToWaiting(signalSymbol, blockedLog); }
        else { addLogToActive(signalSymbol, blockedLog); }
        addAiLog(`[ai-guard] REENTER blocked for ${signalSymbol}: ${errPrefix}`);
      }
      lastHandledSignalKey[signalSymbol] = signalKey;
      return;
    }

    // Price guard – only re-enter if current price is higher than last exit price
    const lastExitPrice = ("exitPrice" in reenterTrade && reenterTrade.exitPrice) ? Number(reenterTrade.exitPrice) : NaN;
    if (Number.isFinite(lastExitPrice) && Number.isFinite(latestClose) && latestClose <= lastExitPrice) {
      const priceLog = `REENTER skipped – current price ₹${latestClose} <= last exit price ₹${lastExitPrice} at ${fmtTime(signal.lastCandleTime)}`;
      if (waitingTrades.find((t) => t.symbol === signalSymbol)) { addLogToWaiting(signalSymbol, priceLog); } else { addLogToActive(signalSymbol, priceLog); }
      lastHandledSignalKey[signalSymbol] = signalKey;
      return;
    }

    // Defense-in-depth: if price is missing or still an index price for bound symbol, reject entry
    if (isBound && (!Number.isFinite(Number(latestClose)) || Number(latestClose) <= 0 || Number(latestClose) > 5000)) {
      console.error(`[trade-engine] REENTER blocked for bound option ${signalSymbol}: invalid price ₹${latestClose} (index price detected). Waiting for real option LTP.`);
      if (waitingTrades.find((t) => t.symbol === signalSymbol)) addLogToWaiting(signalSymbol, `REENTER blocked — real option LTP not available (index price ₹${latestClose} rejected)`);
      else addLogToActive(signalSymbol, `REENTER blocked — real option LTP not available (index price ₹${latestClose} rejected)`);
      return;
    }

    // All guards passed — enter
    const reenterLabel = hasPendingSkip ? "REENTER (skipped candle re-entry)" : "SIGNAL RE-ENTRY";
    const reenterLog = `${reenterLabel} triggered for ₹${latestClose ?? ""} at ${fmtTime(signal.lastCandleTime)}`;
    if (waitingTrades.find((t) => t.symbol === signalSymbol)) {
      activateWaitingTrade(signalSymbol, String(latestClose ?? ""), reenterLog);
    } else if (activeForSymbol && !activeForSymbol.inPosition) {
      updateActiveTradeBuy(signalSymbol, String(latestClose ?? ""), reenterLog);
    }
    delete pendingBuyBuffer[signalSymbol];
    clearWaitingAiSuggestion(signalSymbol);
    setPendingSkippedBuy(signalSymbol, false);
    lastHandledSignalKey[signalSymbol] = signalKey;
    return;

  }

}



// ─── LTP-based SL/Target/Trailing monitoring (from dashboard/page.tsx) ───



function handleLtpMonitoring(ltpMap: Record<string, number>, marketTime?: string) {

  for (const trade of activeTrades) {

    if (trade.status !== "ACTIVE") continue;

    const ltp = ltpMap[trade.symbol];
    if (!Number.isFinite(ltp)) continue;

    const isBacktestMode = !String(lastStrategyCandleTime).includes("-");
    const useCloseForTarget = isBacktestMode || trade.targetMode === "candleClose";
    const useCloseForTrailing = isBacktestMode || trade.trailingMode === "candleClose";
    const useCloseForMinArm = isBacktestMode || trade.minToHoldArmMode === "candleClose";
    const useCloseForMinTrigger = isBacktestMode || trade.minToHoldMode === "candleClose";
    const useCloseForSL = isBacktestMode || trade.slMode === "candleClose";

    const targetPrice = useCloseForTarget && Number.isFinite(lastCandleCloseMap[trade.symbol]) ? lastCandleCloseMap[trade.symbol] : ltp;
    const trailingPrice = useCloseForTrailing && Number.isFinite(lastCandleCloseMap[trade.symbol]) ? lastCandleCloseMap[trade.symbol] : ltp;

    const minTargetArmPrice = useCloseForMinArm && Number.isFinite(lastCandleCloseMap[trade.symbol]) ? lastCandleCloseMap[trade.symbol] : ltp;
    const minTargetTriggerPrice = useCloseForMinTrigger && Number.isFinite(lastCandleCloseMap[trade.symbol]) ? lastCandleCloseMap[trade.symbol] : ltp;

    const slPrice = useCloseForSL && Number.isFinite(lastCandleCloseMap[trade.symbol]) ? lastCandleCloseMap[trade.symbol] : ltp;

    // Price-source tag appended to exit logs — "(Candle close)" when the exit
    // was evaluated against the last completed candle close, "(LTP)" otherwise.
    const pxSrc = (useClose: boolean) =>
      useClose && Number.isFinite(lastCandleCloseMap[trade.symbol]) ? " (Candle close)" : " (LTP)";

    // Use real-time LTP for SL/Minimum Target. Target/Trailing may use LTP or last candle close based on mode.

    const currentTime = marketTime || fmtTime();

    // ── Max Profit / Max Loss check (runs even when NOT in position) ──
    // This is the overall trade-level guard — takes priority over per-cycle SL/target.
    if (trade.maxProfitLossEnabled) {
      const qty = trade.lotSize * trade.lotValue;
      const entry = Number(trade.entryPrice);
      const bestPnl = (trade.inPosition && Number.isFinite(entry)) ? (ltp - entry) * qty : 0;
      const worstPnl = (trade.inPosition && Number.isFinite(entry)) ? (ltp - entry) * qty : 0;

      const ltpPnl = (trade.inPosition && Number.isFinite(entry)) ? (ltp - entry) * qty : 0;

      if (trade.maxProfit > 0 && (trade.pnl + bestPnl) >= trade.maxProfit) {
        const exitPrice = (trade.pnl + ltpPnl) >= trade.maxProfit ? ltp : entry + (trade.maxProfit - trade.pnl) / qty;
        forceExitTrade(trade.symbol, String(exitPrice), trade.pnl + bestPnl, `MAX PROFIT ₹${trade.maxProfit} reached (P/L: ₹${(trade.pnl + bestPnl).toFixed(2)}) at ${currentTime}`);
        continue;
      }

      if (trade.maxLoss > 0 && (trade.pnl + worstPnl) <= -trade.maxLoss) {
        const exitPrice = (trade.pnl + ltpPnl) <= -trade.maxLoss ? ltp : entry + (-trade.maxLoss - trade.pnl) / qty;
        forceExitTrade(trade.symbol, String(exitPrice), trade.pnl + worstPnl, `MAX LOSS ₹${trade.maxLoss} reached (P/L: ₹${(trade.pnl + worstPnl).toFixed(2)}) at ${currentTime}`);
        continue;
      }
    }

    // --- Global Total Exit check ---
    let totalAccountPnl = 0;
    for (const t of activeTrades) {
      totalAccountPnl += t.pnl;
      if (t.inPosition && t.symbol === trade.symbol) {
        const qty = t.lotSize * t.lotValue;
        const entry = Number(t.entryPrice);
        if (Number.isFinite(entry)) {
          totalAccountPnl += (ltp - entry) * qty;
        }
      } else if (t.inPosition && ltpMap[t.symbol]) {
        const otherLtp = ltpMap[t.symbol];
        const qty = t.lotSize * t.lotValue;
        const entry = Number(t.entryPrice);
        if (Number.isFinite(entry)) {
          totalAccountPnl += (otherLtp - entry) * qty;
        }
      }
    }

    if (totalTargetEnabled && totalAccountPnl >= totalTargetValue) {
      executeTotalExit(`TOTAL TARGET ₹${totalTargetValue} reached (Total P/L: ₹${totalAccountPnl.toFixed(2)}) at ${currentTime}`, ltpMap);
      return;
    }

    if (totalLossEnabled && totalAccountPnl <= totalLossValue) {
      executeTotalExit(`TOTAL LOSS ₹${totalLossValue} reached (Total P/L: ₹${totalAccountPnl.toFixed(2)}) at ${currentTime}`, ltpMap);
      return;
    }

    if (!trade.inPosition) {

      const positionKey = `${trade.symbol}-${trade.entryPrice}`;

      triggeredPositions.delete(positionKey);

      armedPositions.delete(positionKey);

      trailingArmedPositions.delete(positionKey);

      // ReEntry After Target logic
      if (
        trade.reEntryAfterTargetEnabled &&
        trade.reEntryExitPrice &&
        trade.reEntrySellTime &&
        Number.isFinite(ltp)
      ) {
        const sellMin = toMinutes(trade.reEntrySellTime);
        const currentMin = toMinutes(lastStrategyCandleTime);
        if (sellMin >= 0 && currentMin >= 0) {
          const candlesSinceSell = currentMin - sellMin;
          const startCandle = trade.reEntryStartCandle ?? 1;
          if (candlesSinceSell <= trade.reEntryCandles) {
            if (candlesSinceSell >= startCandle) {
              const wallSrc = niftySignalBinding[trade.symbol] ?? trade.symbol;
              const closes = recentCloses[wallSrc] || [];

              // chart-history cache — closes + highs, refreshed once per new
              // candle per signal source.
              const srcCandleTime = lastCandleTimeMap[wallSrc] || lastStrategyCandleTime;
              const emaCache = reEntryEmaCache[wallSrc];
              if ((!emaCache || emaCache.candleTime !== srcCandleTime) && !reEntryEmaFetchPending.has(wallSrc)) {
                const peakN = trade.reEntryPeakCandles ?? RE_ENTRY_PEAK_CANDLES;
                reEntryEmaFetchPending.add(wallSrc);
                fetch(`${STRATEGY_URL}/chart-history`)
                  .then((r) => r.json())
                  .then((h) => {
                    const arr = Array.isArray(h?.[wallSrc]) ? h[wallSrc] : [];
                    const cands = arr
                      .map((c: { high?: unknown; close?: unknown }) => ({ high: Number(c?.high), close: Number(c?.close) }))
                      .filter((c) => Number.isFinite(c.high) && Number.isFinite(c.close))
                      .slice(-Math.max(RE_ENTRY_EMA_HISTORY, peakN + 1));
                    reEntryEmaCache[wallSrc] = {
                      candleTime: srcCandleTime,
                      closes: cands.map((c) => c.close),
                      highs: cands.map((c) => c.high),
                    };
                    reEntryEmaFetchPending.delete(wallSrc);
                  })
                  .catch(() => {
                    // Cache the failure under this candle so we retry once per
                    // new candle instead of hammering every tick.
                    reEntryEmaCache[wallSrc] = { candleTime: srcCandleTime, closes: [], highs: [] };
                    reEntryEmaFetchPending.delete(wallSrc);
                  });
              }
              const emaCloses = reEntryEmaCache[wallSrc]?.closes ?? [];
              const peakN = trade.reEntryPeakCandles ?? RE_ENTRY_PEAK_CANDLES;
              const needed = Math.max(RE_ENTRY_EMA_SLOW + RE_ENTRY_EMA_SLOPE_LOOKBACK, peakN + 1);
              if (emaCloses.length < needed) {
                if (lastReEntryBlockedCandle[trade.symbol] !== lastStrategyCandleTime) {
                  lastReEntryBlockedCandle[trade.symbol] = lastStrategyCandleTime;
                  addLogToActive(trade.symbol, `RE-ENTRY blocked — insufficient candle history for EMA (${emaCloses.length}/${needed}) at ${currentTime}`);
                }
                continue;
              }

              // Price must clear the highest close of the previous N candles
              // by the configured points. For bound symbols the comparison
              // runs in the source stream's own scale (latest fake close),
              // never mixing the option's LTP with index candles.
              const peak = Math.max(...emaCloses.slice(-(peakN + 1), -1));
              const reEntryThreshold = peak + (trade.reEntryPoints || 5);
              const srcCur = niftySignalBinding[trade.symbol] ? closes[closes.length - 1] : ltp;
              if (!(Number.isFinite(srcCur) && srcCur > reEntryThreshold)) {
                if (lastReEntryBlockedCandle[trade.symbol] !== lastStrategyCandleTime) {
                  lastReEntryBlockedCandle[trade.symbol] = lastStrategyCandleTime;
                  addLogToActive(trade.symbol, `RE-ENTRY watching — ₹${Number.isFinite(srcCur) ? srcCur.toFixed(2) : "—"} vs ${peakN}-candle peak ₹${peak.toFixed(2)} +${trade.reEntryPoints || 5} (thr ₹${reEntryThreshold.toFixed(2)}) at ${currentTime}`);
                }
                continue;
              }

              // EMA trend gates — EMA10 must sit above EMA30, and EMA10
              // itself must be rising vs N candles ago (slope check — the
              // fast line's own angle, not the gap between the two lines).
              const emaFast = calculateEMA(emaCloses, RE_ENTRY_EMA_FAST);
              const emaSlow = calculateEMA(emaCloses, RE_ENTRY_EMA_SLOW);
              const prevIdx = -(RE_ENTRY_EMA_SLOPE_LOOKBACK + 1);
              const fNow = emaFast[emaFast.length - 1];
              const sNow = emaSlow[emaSlow.length - 1];
              const fPrev = emaFast[emaFast.length + prevIdx];
              if (!(fNow > sNow)) {
                if (lastReEntryBlockedCandle[trade.symbol] !== lastStrategyCandleTime) {
                  lastReEntryBlockedCandle[trade.symbol] = lastStrategyCandleTime;
                  addLogToActive(trade.symbol, `RE-ENTRY blocked — EMA${RE_ENTRY_EMA_FAST} (₹${fNow.toFixed(2)}) below EMA${RE_ENTRY_EMA_SLOW} (₹${sNow.toFixed(2)}) at ${currentTime}`);
                }
                continue;
              }
              if (!(fNow > fPrev)) {
                if (lastReEntryBlockedCandle[trade.symbol] !== lastStrategyCandleTime) {
                  lastReEntryBlockedCandle[trade.symbol] = lastStrategyCandleTime;
                  addLogToActive(trade.symbol, `RE-ENTRY blocked — EMA${RE_ENTRY_EMA_FAST} flat/falling (₹${fPrev.toFixed(2)} → ₹${fNow.toFixed(2)} over ${RE_ENTRY_EMA_SLOPE_LOOKBACK} candles) at ${currentTime}`);
                }
                continue;
              }
              // AI Guard check — block re-entry if AI says sideways/reversing
              const aiSettings = getAiGuardSettings();
              if (aiSettings.reEntryGuardEnabled && isAiGuardActive() && aiSymbolEnabled[trade.symbol] === true) {
                const aiResult = lastAiResult[trade.symbol];
                if (aiResult && (aiResult.blockEntry || aiResult.marketRegime === "UNKNOWN")) {
                  if (lastReEntryBlockedCandle[trade.symbol] !== lastStrategyCandleTime) {
                    lastReEntryBlockedCandle[trade.symbol] = lastStrategyCandleTime;
                    const isAiErr = aiResult.marketRegime === "UNKNOWN";
                    const blockMsg = isAiErr ? `AI error (${aiResult.reason}) treated as Sideways for protection` : `${aiResult.marketRegime} (${aiResult.confidence}%)`;
                    addLogToActive(trade.symbol, `RE-ENTRY blocked by AI Re-Entry Guard — ${blockMsg} at ${currentTime}`);
                    addAiLog(`[ai-guard] Auto re-entry blocked for ${trade.symbol}: ${blockMsg}`);
                  }
                  continue;
                }
              }
              const reEntryLog = `RE-ENTRY triggered at ₹${ltp.toFixed(2)} (₹${srcCur.toFixed(2)} crossed ${peakN}-candle peak ₹${peak.toFixed(2)} +${trade.reEntryPoints || 5} pts between candle ${startCandle} & ${trade.reEntryCandles}, current: ${candlesSinceSell}) at ${currentTime}`;
              updateActiveTradeBuy(trade.symbol, String(ltp), reEntryLog);
              continue;
            }
          } else {
            // Window expired — clear re-entry state
            addLogToActive(trade.symbol, `ReEntry window expired (${trade.reEntryCandles} candles passed since exit)`);
            clearReEntryState(trade.symbol);
          }
        }
      }

      continue;

    }



    const entry = Number(trade.entryPrice);

    if (!Number.isFinite(entry)) continue;



    const positionKey = `${trade.symbol}-${trade.entryPrice}`;

    // ── Scalp SL config — dedicated hold-based stop for scalp positions.
    // When configured (>0) it runs alongside the trade's card SL/trailing SL
    // (whichever breaches first exits): LTP must stay at/below the level for
    // the hold window before exiting.
    const scalpSlPts = trade.scalpKind === "trend" ? trendScalpSlPoints : trade.scalpKind === "jumping" ? trendJumpSlPoints : trade.scalpKind === "sumesh" ? sumeshSlPoints : trade.scalpKind === "suresh" ? sureshSlPoints : trade.scalpKind === "labhesh" ? labheshSlPoints : trade.scalpKind === "burst" ? burstSlPoints : trade.scalpKind === "reversal" ? liveReversalSlPoints : 0;
    const scalpSlHold = trade.scalpKind === "trend" ? trendScalpSlHoldSec : trade.scalpKind === "jumping" ? trendJumpSlHoldSec : trade.scalpKind === "sumesh" ? sumeshSlHoldSec : trade.scalpKind === "suresh" ? sureshSlHoldSec : trade.scalpKind === "labhesh" ? labheshSlHoldSec : trade.scalpKind === "burst" ? burstSlHoldSec : liveReversalSlHoldSec;
    const scalpSlOn = trade.scalpKind !== undefined && scalpSlPts > 0;
    const scalpSlLevel = scalpSlOn ? entry - scalpSlPts : 0;



    if (!armedPositions.has(positionKey)) {

      armedPositions.add(positionKey);

      continue;

    }

    if (triggeredPositions.has(positionKey)) continue;

    // Grace period after BUY — don't fire SL/Target within 5s of entry
    if (lastBuyTimestamp[trade.symbol] && (Date.now() - lastBuyTimestamp[trade.symbol]) < BUY_GRACE_PERIOD_MS) continue;
    if (trade.entryTimestamp && (Date.now() - trade.entryTimestamp) < BUY_GRACE_PERIOD_MS) continue;

    // ── Auto Execute Exit — user-armed exit level (manual exit in a
    // back-and-forth market). Direction latches on first evaluation:
    // trigger above market = target (ltp >= price), below = stop
    // (ltp <= price). Only ever evaluated while inPosition.
    if (trade.autoExecuteExitPrice != null && Number.isFinite(trade.autoExecuteExitPrice)) {
      const exitTrigger = trade.autoExecuteExitPrice;
      let dir = trade.autoExecuteExitDir;
      if (dir !== "up" && dir !== "down") {
        dir = ltp <= exitTrigger ? "up" : "down";
        trade.autoExecuteExitDir = dir;
        persistState();
      }
      const hit = dir === "up" ? ltp >= exitTrigger : ltp <= exitTrigger;
      if (hit) {
        triggeredPositions.add(positionKey);
        trailingArmedPositions.delete(positionKey);
        delete trade.autoExecuteExitPrice;
        delete trade.autoExecuteExitDir;
        completeCycleWithoutExit(trade.symbol, String(ltp), `AUTO EXECUTE EXIT triggered for ₹${ltp} (${dir === "up" ? "reached" : "dropped to"} ₹${exitTrigger}) at ${currentTime} (LTP)`);
        continue;
      }
    }

    const trailingEnabled = trade.targetPointsEnabled && trade.targetPoints > 0 && trade.trailingAfterTargetEnabled && trade.trailingAfterTarget > 0;

    // ── Stop Loss & Trailing Stop Loss Calculation ──
    const effectiveSLEnabled = (trade.isReEntryCycle && trade.reEntryStopLossEnabled) ? true : trade.stopLossNumberEnabled;
    const effectiveSL = (trade.isReEntryCycle && trade.reEntryStopLossEnabled) ? trade.reEntryStopLoss : trade.stopLossNumber;

    let trailedSLLevel = entry - (effectiveSL || 0);
    let slStepsCompleted = 0;
    if (effectiveSLEnabled && effectiveSL > 0) {
      if (typeof trade.trailingSlHighWatermark !== "number" || slPrice > trade.trailingSlHighWatermark) {
        updateTrailingSlHighWatermark(trade.symbol, slPrice);
      }
      const slHighMark = Math.max(trade.trailingSlHighWatermark ?? entry, slPrice);
      if (trade.trailingStopLossEnabled && trade.trailingStopLossSteps > 0) {
        const slGain = Math.max(0, slHighMark - entry);
        slStepsCompleted = Math.floor(slGain / trade.trailingStopLossSteps);
        trailedSLLevel = (entry - effectiveSL) + (slStepsCompleted * trade.trailingStopLossSteps);
      }
      // Percentage SL — floor = pct% below this cycle's entry price. Each
      // BUY / re-entry / force-buy gets an SL exactly pct% below its own
      // entry, instead of points frozen from the form's price at submit.
      if (trade.stopLossPercentageEnabled && (trade.stopLossPercentage ?? 0) > 0) {
        const pctFloor = entry * (1 - (trade.stopLossPercentage ?? 0) / 100);
        trailedSLLevel = Math.max(trailedSLLevel, pctFloor);
      }
    }

    // Log the SL floor once on activation — upward ratchet updates are
    // suppressed to avoid per-tick log spam. A level drop means a new
    // entry/cycle, so the fresh level is logged once again.
    if (scalpSlOn) {
      const prevLogged = lastLoggedSlLevel[trade.symbol];
      if (prevLogged === undefined || Math.abs(prevLogged - scalpSlLevel) > 0.01) {
        addLogToActive(trade.symbol, `${trade.scalpKind === "trend" ? "TREND" : trade.scalpKind === "jumping" ? "JUMPING" : trade.scalpKind === "sumesh" ? "SUMESH" : trade.scalpKind === "suresh" ? "SURESH" : trade.scalpKind === "labhesh" ? "LABHESH" : trade.scalpKind === "burst" ? "BURST" : "REVERSAL"} SCALP SL set at ₹${scalpSlLevel.toFixed(2)} (${scalpSlPts} pts below ₹${entry.toFixed(2)} entry, exits after ${scalpSlHold}s hold) at ${currentTime}`);
        lastLoggedSlLevel[trade.symbol] = scalpSlLevel;
      }
    } else {
      delete lastLoggedSlLevel[trade.symbol];
    }
    // Card SL is logged independently — it stays armed alongside a scalp SL
    const stdSlKey = `${trade.symbol}-std`;
    if (effectiveSLEnabled && (effectiveSL > 0 || (trade.stopLossPercentageEnabled && (trade.stopLossPercentage ?? 0) > 0))) {
      const prevLogged = lastLoggedSlLevel[stdSlKey];
      if (prevLogged === undefined || trailedSLLevel < prevLogged - 0.01) {
        const pct = trade.stopLossPercentage ?? 0;
        const basis = trade.stopLossPercentageEnabled && pct > 0
          ? `${pct}% below ₹${entry.toFixed(2)} entry`
          : `${(effectiveSL || 0)} pts below ₹${entry.toFixed(2)} entry`;
        addLogToActive(trade.symbol, `SL set at ₹${trailedSLLevel.toFixed(2)} (${basis}) at ${currentTime}`);
      }
      lastLoggedSlLevel[stdSlKey] = trailedSLLevel;
    } else {
      delete lastLoggedSlLevel[stdSlKey];
    }

    // ── Watchdog Checkpoints Logic ──
    if (watchdogEnabled) {
      const currentGain = ltp - entry;
      const currentMaxGain = Math.max(trade.watchdogMaxGain ?? 0, currentGain);
      if (currentMaxGain > (trade.watchdogMaxGain ?? 0)) {
        updateWatchdogState(trade.symbol, currentMaxGain);
      }

      // ── Negative Scenario: SL Trigger Checkpoint ──
      if (watchdogSlEnabled && watchdogSlPoints > 0) {
        if (currentGain <= -watchdogSlPoints) {
          const exitPrice = ltp;
          triggeredPositions.add(positionKey);
          trailingArmedPositions.delete(positionKey);
          completeCycleWithoutExit(
            trade.symbol,
            String(exitPrice),
            `WATCHDOG SL exit triggered for ₹${exitPrice.toFixed(2)} (dropped ${Math.abs(currentGain).toFixed(2)} pts backwards from entry ₹${entry.toFixed(2)}, SL trigger: -${watchdogSlPoints} pts) at ${currentTime} (LTP)`
          );
          continue;
        }
      }

      // ── More Scenarios: AI Buffered Entry SL Watch ──
      // Only for positions filled via an AI buffer fire. Watch window = the
      // entry candle + the next candle (1-min candles align to wall-clock
      // minutes). First 20s of each candle is watch-only; afterwards a drop
      // of watchdogAiSlPoints below the buy price triggers an immediate exit.
      const aiWatchAt = aiBufferedEntryWatch[trade.symbol];
      if (aiWatchAt && watchdogAiSlEnabled && watchdogAiSlPoints > 0) {
        const nowMs = Date.now();
        const candlesSinceEntry = Math.floor(nowMs / 60000) - Math.floor(aiWatchAt / 60000);
        if (candlesSinceEntry >= 2) {
          delete aiBufferedEntryWatch[trade.symbol];
        } else {
          const secIntoCandle = (nowMs % 60000) / 1000;
          if (secIntoCandle >= 20 && currentGain <= -watchdogAiSlPoints) {
            const exitPrice = ltp;
            triggeredPositions.add(positionKey);
            trailingArmedPositions.delete(positionKey);
            delete aiBufferedEntryWatch[trade.symbol];
            completeCycleWithoutExit(
              trade.symbol,
              String(exitPrice),
              `WATCHDOG AI-buffer exit triggered for ₹${exitPrice.toFixed(2)} (dropped ${Math.abs(currentGain).toFixed(2)} pts from buffered entry ₹${entry.toFixed(2)}, watch trigger: -${watchdogAiSlPoints} pts) at ${currentTime} (LTP)`
            );
            continue;
          }
        }
      }

      let reachedCp: WatchdogCheckpoint | null = null;
      let reachedCpIndex = 0;

      for (let i = 0; i < watchdogCheckpoints.length; i++) {
        const cp = watchdogCheckpoints[i];
        if (cp.points > 0 && currentMaxGain >= cp.points) {
          if (!reachedCp || cp.points >= reachedCp.points) {
            reachedCp = cp;
            reachedCpIndex = i + 1;
          }
        }
      }

      // Effective exit floor — a trailing checkpoint ratchets its floor up
      // with the peak gain, keeping (points − breakBelow) pts of give-back
      // behind the high instead of a fixed level. At arm time the floor
      // equals breakBelow, identical to fixed mode.
      const effectiveFloor = reachedCp
        ? reachedCp.trailing
          ? Math.max(reachedCp.breakBelow, currentMaxGain - Math.max(0, reachedCp.points - reachedCp.breakBelow))
          : reachedCp.breakBelow
        : 0;

      if (reachedCp && reachedCpIndex > (trade.watchdogArmedCheckpoint ?? 0)) {
        updateWatchdogState(trade.symbol, currentMaxGain, reachedCpIndex);
        addLogToActive(
          trade.symbol,
          `WATCHDOG armed Checkpoint ${reachedCpIndex} (+${reachedCp.points} pts reached) — ${reachedCp.trailing ? `TRAIL mode: floor follows peak −${Math.max(0, reachedCp.points - reachedCp.breakBelow)} pts (now +${effectiveFloor} pts = ₹${(entry + effectiveFloor).toFixed(2)})` : `break floor set at +${reachedCp.breakBelow} pts (₹${(entry + reachedCp.breakBelow).toFixed(2)})`} at ${currentTime}`
        );
        persistState();
      }

      if (reachedCp && currentGain <= effectiveFloor) {
        const exitPrice = ltp;
        triggeredPositions.add(positionKey);
        trailingArmedPositions.delete(positionKey);
        completeCycleWithoutExit(
          trade.symbol,
          String(exitPrice),
          `WATCHDOG exit triggered for ₹${exitPrice.toFixed(2)} (reached +${reachedCp.points} pts, ${reachedCp.trailing ? `trailed off peak +${currentMaxGain.toFixed(1)} pts, dropped below floor +${effectiveFloor.toFixed(1)} pts` : `dropped below +${reachedCp.breakBelow} pts`}) at ${currentTime} (LTP)`
        );
        continue;
      }
    }

    // Minimum Target logic
    const useReEntryMinTarget = trade.isReEntryCycle && trade.reEntryMinTargetEnabled;
    const effectiveMinEnabled = useReEntryMinTarget ? true : trade.minToHoldEnabled;
    const effectiveMinPoints = useReEntryMinTarget ? trade.reEntryMinTargetPoints : trade.minToHold;
    const effectiveMinTrigger = useReEntryMinTarget ? trade.reEntryMinTargetTrigger : (trade.minToHoldTrigger || 2);
    const effectiveMinTrailing = useReEntryMinTarget ? trade.reEntryMinTargetTrailing : trade.minToHoldTrailing;

    if (effectiveMinEnabled && effectiveMinPoints > 0) {
      const trailLevel = entry + effectiveMinPoints;
      const activationLevel = trailLevel + effectiveMinTrigger;

      if (!trailingArmedPositions.has(positionKey)) {
        if (minTargetArmPrice >= activationLevel) {
          trailingArmedPositions.add(positionKey);
          addLogToActive(trade.symbol, `${trade.scalpKind === "trend" ? "TREND SCALP " : trade.scalpKind === "jumping" ? "JUMPING SCALP " : trade.scalpKind === "sumesh" ? "SUMESH SCALP " : trade.scalpKind === "suresh" ? "SURESH SCALP " : trade.scalpKind === "labhesh" ? "LABHESH SCALP " : trade.scalpKind === "burst" ? "BURST SCALP " : trade.scalpKind === "reversal" ? "REVERSAL SCALP " : ""}${useReEntryMinTarget ? "ReEntry " : ""}Minimum target armed at ₹${minTargetArmPrice.toFixed(2)} (activation: ₹${activationLevel.toFixed(2)}${trade.scalpKind !== undefined && scalpingMinTargetHoldSec > 0 ? `, exits after ${scalpingMinTargetHoldSec}s hold below ₹${trailLevel.toFixed(2)}` : ""}) at ${currentTime}`);
          persistState();
        }
      } else {
        if (effectiveMinTrailing && trade.minTargetLockedPrice === undefined) {
          updateMinTargetHighWatermark(trade.symbol, minTargetTriggerPrice);
        }
        const minTargetHigh = trade.minTargetHighWatermark ?? minTargetTriggerPrice;
        const minTargetFloor = (trade.minTargetLockedPrice !== undefined)
          ? trade.minTargetLockedPrice
          : (effectiveMinTrailing ? minTargetHigh - effectiveMinTrigger : trailLevel);

        // Skip trigger check when using candle close and no real candle has arrived since BUY
        const hasRealCloseAfterBuy = !useCloseForMinTrigger || !lastCandleTimeMap[trade.symbol] || !lastBuyCandleTime[trade.symbol] || lastCandleTimeMap[trade.symbol] !== lastBuyCandleTime[trade.symbol];

        if (hasRealCloseAfterBuy && minTargetTriggerPrice <= minTargetFloor) {
          if (effectiveSLEnabled && effectiveSL > 0 && trailedSLLevel > minTargetFloor) {
            // Defer to Trailing SL check below
          } else if (trade.scalpKind !== undefined && scalpingMinTargetHoldSec > 0) {
            // Scalp trades: price must hold at/below the floor for the
            // configured seconds before the min-target exit fires.
            const holdStart = minTargetHoldStart[positionKey];
            if (!holdStart) {
              minTargetHoldStart[positionKey] = Date.now();
            } else if (Date.now() - holdStart >= scalpingMinTargetHoldSec * 1000) {
              const exitPrice = Math.min(minTargetTriggerPrice, minTargetFloor);
              triggeredPositions.add(positionKey);
              trailingArmedPositions.delete(positionKey);
              delete minTargetHoldStart[positionKey];
              completeCycleWithoutExit(trade.symbol, String(exitPrice), `${trade.scalpKind === "trend" ? "TREND SCALP " : trade.scalpKind === "jumping" ? "JUMPING SCALP " : trade.scalpKind === "sumesh" ? "SUMESH SCALP " : trade.scalpKind === "suresh" ? "SURESH SCALP " : trade.scalpKind === "labhesh" ? "LABHESH SCALP " : trade.scalpKind === "burst" ? "BURST SCALP " : trade.scalpKind === "reversal" ? "REVERSAL SCALP " : ""}${useReEntryMinTarget ? "ReEntry " : ""}${effectiveMinTrailing ? "TRAILING MIN TARGET" : "MINIMUM TARGET"} hit for ₹${exitPrice.toFixed(2)} (held ≥${scalpingMinTargetHoldSec}s below floor ₹${minTargetFloor.toFixed(2)}) at ${currentTime}${pxSrc(useCloseForMinTrigger)}`);
              continue;
            }
          } else {
            const exitPrice = Math.min(minTargetTriggerPrice, minTargetFloor);
            triggeredPositions.add(positionKey);
            trailingArmedPositions.delete(positionKey);
            completeCycleWithoutExit(trade.symbol, String(exitPrice), `${trade.scalpKind === "trend" ? "TREND SCALP " : trade.scalpKind === "jumping" ? "JUMPING SCALP " : trade.scalpKind === "sumesh" ? "SUMESH SCALP " : trade.scalpKind === "suresh" ? "SURESH SCALP " : trade.scalpKind === "labhesh" ? "LABHESH SCALP " : trade.scalpKind === "burst" ? "BURST SCALP " : trade.scalpKind === "reversal" ? "REVERSAL SCALP " : ""}${useReEntryMinTarget ? "ReEntry " : ""}${effectiveMinTrailing ? "TRAILING MIN TARGET" : "MINIMUM TARGET"} hit for ₹${exitPrice.toFixed(2)} at ${currentTime}${pxSrc(useCloseForMinTrigger)}`);
            continue;
          }
        } else {
          delete minTargetHoldStart[positionKey];
        }
      }
    } else {
      trailingArmedPositions.delete(positionKey);
    }

    // Trailing after target
    if (trailingEnabled && trade.trailingTrailActive) {
      const peakPrice = trailingPrice;
      if (typeof trade.trailingHighWatermark !== "number" || peakPrice > trade.trailingHighWatermark) {
        updateHighWatermark(trade.symbol, peakPrice);
      }
      const highMark = trade.trailingHighWatermark ?? peakPrice;
      const trailingFloor = (trade.minTargetLockedPrice !== undefined)
        ? Math.max(highMark - trade.trailingAfterTarget, trade.minTargetLockedPrice)
        : (highMark - trade.trailingAfterTarget);

      if (trailingPrice <= trailingFloor) {
        if (effectiveSLEnabled && effectiveSL > 0 && trailedSLLevel > trailingFloor) {
          // Defer to Trailing SL check below
        } else {
          const exitPrice = Math.min(trailingPrice, trailingFloor);
          triggeredPositions.add(positionKey);
          completeCycleWithoutExit(trade.symbol, String(exitPrice), `Trailing target hit for ₹${exitPrice} at ${currentTime}${pxSrc(useCloseForTrailing)}`);
          continue;
        }
      }
    }

    // Target hit
    if (trade.targetPointsEnabled && trade.targetPoints > 0 && (targetPrice - entry) >= trade.targetPoints) {
      const targetLevel = entry + trade.targetPoints;
      const targetPriceDiff = targetPrice - entry;
      const tgtExit = targetPriceDiff >= trade.targetPoints ? targetPrice : targetLevel;

      if (trailingEnabled) {
        if (!trade.trailingTrailActive) {
          activateTrailing(trade.symbol, tgtExit, currentTime);
          if (effectiveMinEnabled && effectiveMinTrailing && trailingArmedPositions.has(positionKey)) {
            const lockedPrice = targetLevel - effectiveMinTrigger;
            lockMinTargetPrice(trade.symbol, lockedPrice);
            addLogToActive(trade.symbol, `${useReEntryMinTarget ? "ReEntry " : ""}Trailing min target locked at ₹${lockedPrice.toFixed(2)} at ${currentTime}`);
          }
        }
        continue;
      }

      triggeredPositions.add(positionKey);
      completeCycleWithoutExit(trade.symbol, String(tgtExit), `TARGET hit for ₹${tgtExit} at ${currentTime}${pxSrc(useCloseForTarget)}`);
      continue;
    }

    // ── Scalp SL — hold-based: fires only when LTP stays at/below the level
    // for the full hold window; a wick below resets nothing but doesn't exit.
    if (scalpSlOn) {
      if (ltp <= scalpSlLevel) {
        const holdStart = scalpSlHoldStart[positionKey];
        if (!holdStart) {
          scalpSlHoldStart[positionKey] = Date.now();
        } else if (Date.now() - holdStart >= scalpSlHold * 1000) {
          triggeredPositions.add(positionKey);
          trailingArmedPositions.delete(positionKey);
          delete scalpSlHoldStart[positionKey];
          completeCycleWithoutExit(trade.symbol, String(ltp), `${trade.scalpKind === "trend" ? "TREND" : trade.scalpKind === "jumping" ? "JUMPING" : trade.scalpKind === "sumesh" ? "SUMESH" : trade.scalpKind === "suresh" ? "SURESH" : trade.scalpKind === "labhesh" ? "LABHESH" : trade.scalpKind === "burst" ? "BURST" : "REVERSAL"} SCALP SL hit for ₹${ltp.toFixed(2)} (held ≥${scalpSlHold}s below SL ₹${scalpSlLevel.toFixed(2)}) at ${currentTime} (LTP)`);
          continue;
        }
      } else {
        delete scalpSlHoldStart[positionKey];
      }
    }

    // Stop loss hit (Standard or Trailed) — stays armed alongside a scalp SL;
    // whichever level is breached first exits the position
    if (effectiveSLEnabled && effectiveSL > 0 && slPrice <= trailedSLLevel) {
      const slExit = slPrice <= trailedSLLevel ? slPrice : trailedSLLevel;
      triggeredPositions.add(positionKey);
      trailingArmedPositions.delete(positionKey);

      let slLog: string;
      if (trade.isReEntryCycle) {
        slLog = (trade.trailingStopLossEnabled && slStepsCompleted > 0)
          ? `RE-ENTRY TRAILING STOPLOSS hit for ₹${slExit} (trailed to ₹${trailedSLLevel.toFixed(2)}) at ${currentTime}${pxSrc(useCloseForSL)}`
          : `RE-ENTRY STOPLOSS hit for ₹${slExit} at ${currentTime}${pxSrc(useCloseForSL)}`;
      } else {
        slLog = (trade.trailingStopLossEnabled && slStepsCompleted > 0)
          ? `TRAILING STOPLOSS hit for ₹${slExit} (trailed to ₹${trailedSLLevel.toFixed(2)}) at ${currentTime}${pxSrc(useCloseForSL)}`
          : `STOPLOSS hit for ₹${slExit} at ${currentTime}${pxSrc(useCloseForSL)}`;
      }

      completeCycleWithoutExit(trade.symbol, String(slExit), slLog);
      continue;
    }

    // Sell when in loss for X candles
    if (trade.sellWhenLossCandlesEnabled && trade.sellWhenLossCandles > 0 && ltp < entry) {
      const entryMin = toMinutes(trade.entryTime);
      const currentMin = toMinutes(lastStrategyCandleTime);
      if (entryMin >= 0 && currentMin >= 0) {
        const candlesSinceEntry = currentMin - entryMin;
        if (candlesSinceEntry >= trade.sellWhenLossCandles) {
          triggeredPositions.add(positionKey);
          completeCycleWithoutExit(trade.symbol, String(ltp), `SELL (in loss for ${candlesSinceEntry} candles) at ₹${ltp} at ${currentTime} (LTP)`);
          continue;
        }
      }
    }


  }

}



// ─── Scalp Dog status logging ───
// Per-symbol lifecycle on the trade card so a silent failure is visible:
// "initiated" when the symbol joins the watch list, then "ready" once the
// NIFTY feed is live, or "NOT ready — <reason>" while it isn't.
const scalpDogStatus: Record<string, "initiated" | "ready" | "notReady"> = {};
const scalpDogNotReadyReason: Record<string, string> = {};

function reportScalpDogStatus(ltpMap: Record<string, number>) {
  const armed = watchdogEnabled && scalpingEnabled && (liveReversalEnabled || trendScalpEnabled || trendJumpEnabled || sumeshEnabled || sureshEnabled);
  const watchList = armed
    ? [
        ...waitingTrades.filter((t) => scalpingSymbols[t.symbol] !== false),
        ...activeTrades.filter((t) => t.status === "ACTIVE" && !t.inPosition && scalpingSymbols[t.symbol] !== false),
      ]
    : [];
  const watched = new Set(watchList.map((t) => t.symbol));
  for (const sym of Object.keys(scalpDogStatus)) {
    if (!watched.has(sym)) { delete scalpDogStatus[sym]; delete scalpDogNotReadyReason[sym]; }
  }
  if (watchList.length === 0) return;

  const nifty = getNiftyCandleState();
  const n = nifty.completedCandles.length;
  let reason = "";
  if (!nifty.prevCandle || !nifty.currentCandle) reason = "NIFTY 50 feed not loaded (0 candles)";
  else if (!Number.isFinite(nifty.ltp) || nifty.ltp <= 0) reason = "NIFTY 50 LTP unavailable";
  else if ((trendScalpEnabled || trendJumpEnabled) && n < TREND_EMA_SLOW) reason = `only ${n} NIFTY candles — EMA${TREND_EMA_SLOW} strategies need ${TREND_EMA_SLOW}`;
  else if (sumeshEnabled && n < SUMESH_TF_MIN * 2) reason = `only ${n} NIFTY candles — Sumesh needs ${SUMESH_TF_MIN * 2} for 2 completed 5-min bars`;
  else if (sureshEnabled && n < SUMESH_TF_MIN) reason = `only ${n} NIFTY candles — Suresh needs ${SUMESH_TF_MIN} for 1 completed 5-min bar`;

  const strategies = [liveReversalEnabled && "Live Reversal", trendScalpEnabled && "Trend Following", trendJumpEnabled && "Trend Jumping", sumeshEnabled && "Sumesh Scalp", sureshEnabled && "Suresh Scalp", labheshEnabled && "Labhesh Scalp", burstEnabled && "Burst Entry"].filter(Boolean).join(" + ");
  const log = (sym: string, msg: string) => {
    console.log(`[scalp-dog] ${sym}: ${msg}`);
    if (waitingTrades.some((w) => w.symbol === sym)) addLogToWaiting(sym, msg);
    else addLogToActive(sym, msg);
  };

  for (const t of watchList) {
    const sym = t.symbol;
    if (!scalpDogStatus[sym]) {
      scalpDogStatus[sym] = "initiated";
      log(sym, `SCALP DOG initiated — watching ${sym} (${strategies})`);
    }
    const hasLtp = Number.isFinite(ltpMap[sym]) && ltpMap[sym] > 0;
    const symReason = reason || (!hasLtp ? `no option LTP for ${sym}` : "");
    if (!symReason && scalpDogStatus[sym] !== "ready") {
      scalpDogStatus[sym] = "ready";
      delete scalpDogNotReadyReason[sym];
      log(sym, `SCALP DOG initiation SUCCESS — NIFTY feed live (${n} candles, LTP ${nifty.ltp.toFixed(1)}), option LTP ₹${ltpMap[sym].toFixed(2)}`);
    } else if (symReason && scalpDogNotReadyReason[sym] !== symReason) {
      scalpDogStatus[sym] = "notReady";
      scalpDogNotReadyReason[sym] = symReason;
      log(sym, `SCALP DOG NOT ready — ${symReason}`);
    }
  }
}

// ─── Scalping Watchdog Engine ───
// Live reversal scalping on NIFTY 50 1-minute feed with option price backtracking
function checkScalpingWatchdog(ltpMap: Record<string, number>) {
  if (!watchdogEnabled || !scalpingEnabled || !liveReversalEnabled) return;

  const scalpWatchList = [
    ...waitingTrades.filter((t) => scalpingSymbols[t.symbol] !== false && scalpTimeOk(t)),
    ...activeTrades.filter((t) => t.status === "ACTIVE" && !t.inPosition && scalpingSymbols[t.symbol] !== false && scalpTimeOk(t)),
  ];
  if (scalpWatchList.length === 0) return;

  const niftyState = getNiftyCandleState();
  if (!niftyState.prevCandle || !niftyState.currentCandle) return;

  const { prevCandle, currentCandle, completedCandles, ltp: niftyLtp } = niftyState;
  if (!Number.isFinite(niftyLtp) || niftyLtp <= 0) return;

  const candleTime = String(currentCandle.time);

  // Snapshot each symbol's premium at the first tick of the live candle —
  // that's the option's price at the previous candle's close, the baseline
  // for the premium-%-confirmation check.
  for (const t of scalpWatchList) {
    const ltp = ltpMap[t.symbol];
    if (!Number.isFinite(ltp) || ltp <= 0) continue;
    const b = scalpPremiumBaseline[t.symbol];
    if (!b || b.candleTime !== candleTime) {
      scalpPremiumBaseline[t.symbol] = { price: ltp, candleTime };
    }
  }

  if (lastScalpCandleTime === candleTime) return;

  // Reset watching period state upon new candle arrival
  if (lastHoldCandleTime !== candleTime) {
    lastHoldCandleTime = candleTime;
    watchSawTargetCE = false;
    watchDippedBelowCE = false;
    watchSawTargetPE = false;
    watchDippedBelowPE = false;
    engulfSustainStartCE = null;
    engulfSustainStartPE = null;
    engulfArmedCE = false;
    engulfArmedPE = false;
    engulfExtSustainStartCE = null;
    engulfExtSustainStartPE = null;
    engulfExtArmedCE = false;
    engulfExtArmedPE = false;
    reversalRoomSkipLoggedCE = false;
    reversalRoomSkipLoggedPE = false;
  }

  // Elapsed seconds into the live candle
  const now = new Date();
  const elapsedSec = now.getSeconds();
  const currentTime = now.toLocaleTimeString("en-GB", { hour12: false });

  // ── Reversal-room gate (common to all three trigger paths) ──
  // CE fires only when a real dip exists to reverse from: the lowest low of
  // the last `liveReversalRoomMin` completed candles must be ≥`liveReversalRoomPts`
  // pts below live NIFTY. PE is mirrored — the window's highest high must be
  // ≥ that many pts above live.
  let roomMinLow = Infinity;
  let roomMaxHigh = -Infinity;
  for (const c of completedCandles.slice(-liveReversalRoomMin)) {
    if (c.low < roomMinLow) roomMinLow = c.low;
    if (c.high > roomMaxHigh) roomMaxHigh = c.high;
  }
  const ceHasRoom = Number.isFinite(roomMinLow) && niftyLtp - roomMinLow >= liveReversalRoomPts;
  const peHasRoom = Number.isFinite(roomMaxHigh) && roomMaxHigh - niftyLtp >= liveReversalRoomPts;
  const logRoomSkip = (side: "CE" | "PE") => {
    if (side === "CE" ? reversalRoomSkipLoggedCE : reversalRoomSkipLoggedPE) return;
    if (side === "CE") reversalRoomSkipLoggedCE = true;
    else reversalRoomSkipLoggedPE = true;
    const gap = side === "CE" ? niftyLtp - roomMinLow : roomMaxHigh - niftyLtp;
    const dir = side === "CE" ? "low only" : "high only +";
    const skipLog = `REVERSAL SCALP skipped — no reversal room (${liveReversalRoomMin}-min ${dir}${gap.toFixed(1)} pts vs need ${liveReversalRoomPts})`;
    for (const t of scalpWatchList) {
      if (!t.symbol.endsWith(side)) continue;
      if (waitingTrades.some((w) => w.symbol === t.symbol)) addLogToWaiting(t.symbol, skipLog);
      else addLogToActive(t.symbol, skipLog);
    }
  };

  // ── Engulfing-reversal scalp ──
  // Base candle (2 completed back) → small middle candle ("koorakkatam") →
  // LIVE engulfing candle is the trigger. For CE the live green must reach
  // body ≥1.25× the red base body AND cover the base open within its first
  // 30s, then sustain that height for trendScalpHoldSec → armed, and fires
  // mid-candle the moment option premium confirms. Armed until candle ends
  // (still requires price above base open at fire). PE mirrored.
  const engulfBaseCandle = completedCandles.length >= 2 ? completedCandles[completedCandles.length - 2] : null;
  if (engulfBaseCandle) {
    const baseRed = engulfBaseCandle.close < engulfBaseCandle.open ? engulfBaseCandle : null;
    const baseRedBody = baseRed ? baseRed.open - baseRed.close : 0;
    const baseGreen = engulfBaseCandle.close > engulfBaseCandle.open ? engulfBaseCandle : null;
    const baseGreenBody = baseGreen ? baseGreen.close - baseGreen.open : 0;
    const middleCandleBody = Math.abs(prevCandle.close - prevCandle.open);

    const middleIsSmallForCE = baseRed != null && (middleCandleBody < liveReversalMinHealthyBody || middleCandleBody <= baseRedBody * 0.5);
    const middleIsSmallForPE = baseGreen != null && (middleCandleBody < liveReversalMinHealthyBody || middleCandleBody <= baseGreenBody * 0.5);

    // CE: live green reached ≥1.25× base body and covered the base open
    const engulfHeightCE =
      baseRed != null &&
      baseRedBody >= liveReversalMinHealthyBody &&
      middleIsSmallForCE &&
      niftyLtp - currentCandle.open >= 1.25 * baseRedBody &&
      niftyLtp > baseRed.open;

    if (engulfHeightCE && elapsedSec <= 30) {
      if (engulfSustainStartCE == null) engulfSustainStartCE = elapsedSec;
      if (elapsedSec - engulfSustainStartCE >= trendScalpHoldSec) engulfArmedCE = true;
    } else if (!engulfArmedCE) {
      engulfSustainStartCE = null;
    }

    if (engulfArmedCE && baseRed != null && niftyLtp > baseRed.open && !ceHasRoom) logRoomSkip("CE");
    if (engulfArmedCE && ceHasRoom && baseRed != null && niftyLtp > baseRed.open) {
      for (const t of scalpWatchList) {
        if (!t.symbol.endsWith("CE")) continue;
        const hist = symbolPriceHistory[t.symbol] || [];
        const optLtp = ltpMap[t.symbol] ?? (hist.length > 0 ? hist[hist.length - 1] : NaN);
        if (!Number.isFinite(optLtp) || optLtp <= 0) continue;
        if (hist.length >= 2 && optLtp < hist[hist.length - 2]) continue;

        const base = scalpPremiumBaseline[t.symbol]?.price;
        const need = Number.isFinite(base) ? base! * (1 + scalpingPremiumConfirmPct / 100) : Infinity;
        if (optLtp < need) {
          const reason = !Number.isFinite(base)
            ? "no premium baseline at prev close"
            : `premium +${(((optLtp / base!) - 1) * 100).toFixed(1)}% vs need +${scalpingPremiumConfirmPct}%`;
          console.log(`[scalping-watchdog] ${t.symbol} skipped — option not confirming (${reason})`);
          const skipLog = `REVERSAL SCALP skipped — option not confirming (${reason})`;
          if (waitingTrades.some((w) => w.symbol === t.symbol)) addLogToWaiting(t.symbol, skipLog);
          else addLogToActive(t.symbol, skipLog);
          continue;
        }

        const logMsg = `WATCHDOG REVERSAL SCALPING BUY (CE ENGULF — red base ${baseRedBody.toFixed(1)} → small middle → live green hit 1.25× body and covered base open ${baseRed.open.toFixed(1)} within ${engulfSustainStartCE ?? elapsedSec}s, sustained ${trendScalpHoldSec}s; premium +${(((optLtp / base!) - 1) * 100).toFixed(1)}% off ₹${base!.toFixed(1)}) at ₹${optLtp.toFixed(2)} at ${currentTime}`;
        console.log(`[scalping-watchdog] Triggering BUY for ${t.symbol} — ${logMsg}`);
        if (waitingTrades.some((w) => w.symbol === t.symbol)) {
          activateWaitingTrade(t.symbol, String(optLtp), logMsg);
        } else {
          updateActiveTradeBuy(t.symbol, String(optLtp), logMsg, true);
        }
        lastScalpCandleTime = candleTime;
        break;
      }
    }

    // PE: live red reached ≥1.25× base body and covered the base open
    const engulfHeightPE =
      baseGreen != null &&
      baseGreenBody >= liveReversalMinHealthyBody &&
      middleIsSmallForPE &&
      currentCandle.open - niftyLtp >= 1.25 * baseGreenBody &&
      niftyLtp < baseGreen.open;

    if (engulfHeightPE && elapsedSec <= 30) {
      if (engulfSustainStartPE == null) engulfSustainStartPE = elapsedSec;
      if (elapsedSec - engulfSustainStartPE >= trendScalpHoldSec) engulfArmedPE = true;
    } else if (!engulfArmedPE) {
      engulfSustainStartPE = null;
    }

    if (engulfArmedPE && baseGreen != null && niftyLtp < baseGreen.open && !peHasRoom) logRoomSkip("PE");
    if (engulfArmedPE && peHasRoom && baseGreen != null && niftyLtp < baseGreen.open) {
      for (const t of scalpWatchList) {
        if (!t.symbol.endsWith("PE")) continue;
        const hist = symbolPriceHistory[t.symbol] || [];
        const optLtp = ltpMap[t.symbol] ?? (hist.length > 0 ? hist[hist.length - 1] : NaN);
        if (!Number.isFinite(optLtp) || optLtp <= 0) continue;
        if (hist.length >= 2 && optLtp < hist[hist.length - 2]) continue;

        const base = scalpPremiumBaseline[t.symbol]?.price;
        const need = Number.isFinite(base) ? base! * (1 + scalpingPremiumConfirmPct / 100) : Infinity;
        if (optLtp < need) {
          const reason = !Number.isFinite(base)
            ? "no premium baseline at prev close"
            : `premium +${(((optLtp / base!) - 1) * 100).toFixed(1)}% vs need +${scalpingPremiumConfirmPct}%`;
          console.log(`[scalping-watchdog] ${t.symbol} skipped — option not confirming (${reason})`);
          const skipLog = `REVERSAL SCALP skipped — option not confirming (${reason})`;
          if (waitingTrades.some((w) => w.symbol === t.symbol)) addLogToWaiting(t.symbol, skipLog);
          else addLogToActive(t.symbol, skipLog);
          continue;
        }

        const logMsg = `WATCHDOG REVERSAL SCALPING BUY (PE ENGULF — green base ${baseGreenBody.toFixed(1)} → small middle → live red hit 1.25× body and covered base open ${baseGreen.open.toFixed(1)} within ${engulfSustainStartPE ?? elapsedSec}s, sustained ${trendScalpHoldSec}s; premium +${(((optLtp / base!) - 1) * 100).toFixed(1)}% off ₹${base!.toFixed(1)}) at ₹${optLtp.toFixed(2)} at ${currentTime}`;
        console.log(`[scalping-watchdog] Triggering BUY for ${t.symbol} — ${logMsg}`);
        if (waitingTrades.some((w) => w.symbol === t.symbol)) {
          activateWaitingTrade(t.symbol, String(optLtp), logMsg);
        } else {
          updateActiveTradeBuy(t.symbol, String(optLtp), logMsg, true);
        }
        lastScalpCandleTime = candleTime;
        break;
      }
    }
  }

  // ── Engulfing-reversal extended scalp ──
  // Base candle → 2–5 small middle candles ("koorakkatam": body < Min Healthy
  // Body or ≤60% of base body, and each middle BODY stays on the base side of
  // the base open — wicks may poke through) → LIVE engulfing candle reaches
  // ≥1.25× base body and covers the base open within its first 30s, sustains
  // trendScalpHoldSec → armed, fires mid-candle once premium confirms. PE mirrored.
  if (lastScalpCandleTime !== candleTime) {
    const findExtBase = (side: "CE" | "PE") => {
      const n = completedCandles.length;
      for (let k = 2; k <= 5 && n - 1 - k >= 0; k++) {
        const b = completedCandles[n - 1 - k];
        const body = side === "CE" ? b.open - b.close : b.close - b.open;
        if (body < liveReversalMinHealthyBody) continue;
        const middles = completedCandles.slice(n - k);
        const ok = middles.every((m) => {
          const mBody = Math.abs(m.close - m.open);
          const small = mBody < liveReversalMinHealthyBody || mBody <= body * 0.6;
          const onSide = side === "CE" ? Math.max(m.open, m.close) <= b.open : Math.min(m.open, m.close) >= b.open;
          return small && onSide;
        });
        if (ok) return { base: b, body, middles: k };
      }
      return null;
    };

    const fireExt = (side: "CE" | "PE", ext: { base: { open: number }; body: number; middles: number }, sustainStart: number | null) => {
      for (const t of scalpWatchList) {
        if (!t.symbol.endsWith(side)) continue;
        const hist = symbolPriceHistory[t.symbol] || [];
        const optLtp = ltpMap[t.symbol] ?? (hist.length > 0 ? hist[hist.length - 1] : NaN);
        if (!Number.isFinite(optLtp) || optLtp <= 0) continue;
        if (hist.length >= 2 && optLtp < hist[hist.length - 2]) continue;

        const base = scalpPremiumBaseline[t.symbol]?.price;
        const need = Number.isFinite(base) ? base! * (1 + scalpingPremiumConfirmPct / 100) : Infinity;
        if (optLtp < need) {
          const reason = !Number.isFinite(base)
            ? "no premium baseline at prev close"
            : `premium +${(((optLtp / base!) - 1) * 100).toFixed(1)}% vs need +${scalpingPremiumConfirmPct}%`;
          console.log(`[scalping-watchdog] ${t.symbol} skipped — option not confirming (${reason})`);
          const skipLog = `REVERSAL SCALP skipped — option not confirming (${reason})`;
          if (waitingTrades.some((w) => w.symbol === t.symbol)) addLogToWaiting(t.symbol, skipLog);
          else addLogToActive(t.symbol, skipLog);
          continue;
        }

        const desc = side === "CE"
          ? `red base ${ext.body.toFixed(1)} → ${ext.middles} small middles → live green hit 1.25× body and covered base open`
          : `green base ${ext.body.toFixed(1)} → ${ext.middles} small middles → live red hit 1.25× body and covered base open`;
        const logMsg = `WATCHDOG REVERSAL SCALPING BUY (${side} ENGULF EXT — ${desc} ${ext.base.open.toFixed(1)} within ${sustainStart ?? elapsedSec}s, sustained ${trendScalpHoldSec}s; premium +${(((optLtp / base!) - 1) * 100).toFixed(1)}% off ₹${base!.toFixed(1)}) at ₹${optLtp.toFixed(2)} at ${currentTime}`;
        console.log(`[scalping-watchdog] Triggering BUY for ${t.symbol} — ${logMsg}`);
        if (waitingTrades.some((w) => w.symbol === t.symbol)) {
          activateWaitingTrade(t.symbol, String(optLtp), logMsg);
        } else {
          updateActiveTradeBuy(t.symbol, String(optLtp), logMsg, true);
        }
        lastScalpCandleTime = candleTime;
        return;
      }
    };

    const extCE = findExtBase("CE");
    if (extCE) {
      const height = niftyLtp - currentCandle.open >= 1.25 * extCE.body && niftyLtp > extCE.base.open;
      if (height && elapsedSec <= 30) {
        if (engulfExtSustainStartCE == null) engulfExtSustainStartCE = elapsedSec;
        if (elapsedSec - engulfExtSustainStartCE >= trendScalpHoldSec) engulfExtArmedCE = true;
      } else if (!engulfExtArmedCE) {
        engulfExtSustainStartCE = null;
      }
      if (engulfExtArmedCE && niftyLtp > extCE.base.open && !ceHasRoom) logRoomSkip("CE");
      if (engulfExtArmedCE && ceHasRoom && niftyLtp > extCE.base.open) fireExt("CE", extCE, engulfExtSustainStartCE);
    }

    const extPE = lastScalpCandleTime !== candleTime ? findExtBase("PE") : null;
    if (extPE) {
      const height = currentCandle.open - niftyLtp >= 1.25 * extPE.body && niftyLtp < extPE.base.open;
      if (height && elapsedSec <= 30) {
        if (engulfExtSustainStartPE == null) engulfExtSustainStartPE = elapsedSec;
        if (elapsedSec - engulfExtSustainStartPE >= trendScalpHoldSec) engulfExtArmedPE = true;
      } else if (!engulfExtArmedPE) {
        engulfExtSustainStartPE = null;
      }
      if (engulfExtArmedPE && niftyLtp < extPE.base.open && !peHasRoom) logRoomSkip("PE");
      if (engulfExtArmedPE && peHasRoom && niftyLtp < extPE.base.open) fireExt("PE", extPE, engulfExtSustainStartPE);
    }
  }

  // Previous candle body height in Nifty points
  const prevBody = Math.abs(prevCandle.close - prevCandle.open);
  if (prevBody < liveReversalMinHealthyBody) return;

  // ── CE Scalp: Bullish Reversal after healthy RED candle ──
  const isRedToGreenReversal =
    prevCandle.close < prevCandle.open && // prev candle was RED
    niftyLtp > currentCandle.open &&      // live candle is GREEN
    niftyLtp > prevCandle.open;           // crossed above prev RED candle's open!

  if (isRedToGreenReversal) {
    const greenMove = niftyLtp - currentCandle.open;

    // During the entire 10-second watching period (20s to 30s):
    if (elapsedSec >= 20 && elapsedSec <= 30) {
      if (greenMove >= 1.5 * prevBody) {
        watchSawTargetCE = true;
      } else {
        watchDippedBelowCE = true;
      }
    }

    const isBurst = elapsedSec >= 5 && elapsedSec <= 20 && greenMove >= 2.0 * prevBody;
    // After watching period (>= 30s): triggered if sustained throughout and at +50% or higher
    const isSustained = elapsedSec >= 30 && greenMove >= 1.5 * prevBody && watchSawTargetCE && !watchDippedBelowCE;

    if ((isBurst || isSustained) && !ceHasRoom) logRoomSkip("CE");
    if ((isBurst || isSustained) && ceHasRoom) {
      const ceCandidates = scalpWatchList.filter((t) => t.symbol.endsWith("CE"));
      for (const t of ceCandidates) {
        // Backtracking check: ensure option LTP is holding / increasing
        const hist = symbolPriceHistory[t.symbol] || [];
        const currentOptionLtp = ltpMap[t.symbol] ?? (hist.length > 0 ? hist[hist.length - 1] : NaN);
        if (!Number.isFinite(currentOptionLtp) || currentOptionLtp <= 0) continue;

        if (hist.length >= 2) {
          const prevOptionLtp = hist[hist.length - 2];
          if (currentOptionLtp < prevOptionLtp) continue;
        }

        // Premium confirmation — option must be +pct% above its price at the
        // previous candle's close (baseline snapshotted at rollover).
        const base = scalpPremiumBaseline[t.symbol]?.price;
        const need = Number.isFinite(base) ? base! * (1 + scalpingPremiumConfirmPct / 100) : Infinity;
        if (currentOptionLtp < need) {
          const reason = !Number.isFinite(base)
            ? "no premium baseline at prev close"
            : `premium +${(((currentOptionLtp / base!) - 1) * 100).toFixed(1)}% vs need +${scalpingPremiumConfirmPct}%`;
          console.log(`[scalping-watchdog] ${t.symbol} skipped — option not confirming (${reason})`);
          const skipLog = `REVERSAL SCALP skipped — option not confirming (${reason})`;
          if (waitingTrades.some((w) => w.symbol === t.symbol)) addLogToWaiting(t.symbol, skipLog);
          else addLogToActive(t.symbol, skipLog);
          continue;
        }

        const patternType = isBurst
          ? `BURST (2x height in ${elapsedSec}s)`
          : `SUSTAINED (held +50% across 20-30s window, triggered at ${elapsedSec}s)`;

        const logMsg = `WATCHDOG REVERSAL SCALPING BUY (CE ${patternType} — Nifty reversed +${greenMove.toFixed(1)} pts above red open ${prevCandle.open}; premium +${(((currentOptionLtp / base!) - 1) * 100).toFixed(1)}% off ₹${base!.toFixed(1)}) at ₹${currentOptionLtp.toFixed(2)} at ${currentTime}`;

        console.log(`[scalping-watchdog] Triggering BUY for ${t.symbol} — ${logMsg}`);
        if (waitingTrades.some((w) => w.symbol === t.symbol)) {
          activateWaitingTrade(t.symbol, String(currentOptionLtp), logMsg);
        } else {
          updateActiveTradeBuy(t.symbol, String(currentOptionLtp), logMsg, true);
        }

        lastScalpCandleTime = candleTime;
        break; // One scalp buy per signal
      }
    }
  } else if (elapsedSec >= 20 && elapsedSec <= 30) {
    watchDippedBelowCE = true;
  }

  // ── PE Scalp: Bearish Reversal after healthy GREEN candle ──
  const isGreenToRedReversal =
    prevCandle.close > prevCandle.open && // prev candle was GREEN
    niftyLtp < currentCandle.open &&      // live candle is RED
    niftyLtp < prevCandle.open;           // crossed below prev GREEN candle's open!

  if (isGreenToRedReversal) {
    const redMove = currentCandle.open - niftyLtp;

    // During the entire 10-second watching period (20s to 30s):
    if (elapsedSec >= 20 && elapsedSec <= 30) {
      if (redMove >= 1.5 * prevBody) {
        watchSawTargetPE = true;
      } else {
        watchDippedBelowPE = true;
      }
    }

    const isBurst = elapsedSec >= 5 && elapsedSec <= 20 && redMove >= 2.0 * prevBody;
    // After watching period (>= 30s): triggered if sustained throughout and at -50% or lower
    const isSustained = elapsedSec >= 30 && redMove >= 1.5 * prevBody && watchSawTargetPE && !watchDippedBelowPE;

    if ((isBurst || isSustained) && !peHasRoom) logRoomSkip("PE");
    if ((isBurst || isSustained) && peHasRoom) {
      const peCandidates = scalpWatchList.filter((t) => t.symbol.endsWith("PE"));
      for (const t of peCandidates) {
        // Backtracking check: ensure option LTP is holding / increasing
        const hist = symbolPriceHistory[t.symbol] || [];
        const currentOptionLtp = ltpMap[t.symbol] ?? (hist.length > 0 ? hist[hist.length - 1] : NaN);
        if (!Number.isFinite(currentOptionLtp) || currentOptionLtp <= 0) continue;

        if (hist.length >= 2) {
          const prevOptionLtp = hist[hist.length - 2];
          if (currentOptionLtp < prevOptionLtp) continue;
        }

        // Premium confirmation — option must be +pct% above its price at the
        // previous candle's close (PE premium rises when NIFTY drops).
        const base = scalpPremiumBaseline[t.symbol]?.price;
        const need = Number.isFinite(base) ? base! * (1 + scalpingPremiumConfirmPct / 100) : Infinity;
        if (currentOptionLtp < need) {
          const reason = !Number.isFinite(base)
            ? "no premium baseline at prev close"
            : `premium +${(((currentOptionLtp / base!) - 1) * 100).toFixed(1)}% vs need +${scalpingPremiumConfirmPct}%`;
          console.log(`[scalping-watchdog] ${t.symbol} skipped — option not confirming (${reason})`);
          const skipLog = `REVERSAL SCALP skipped — option not confirming (${reason})`;
          if (waitingTrades.some((w) => w.symbol === t.symbol)) addLogToWaiting(t.symbol, skipLog);
          else addLogToActive(t.symbol, skipLog);
          continue;
        }

        const patternType = isBurst
          ? `BURST (2x height in ${elapsedSec}s)`
          : `SUSTAINED (held +50% across 20-30s window, triggered at ${elapsedSec}s)`;

        const logMsg = `WATCHDOG REVERSAL SCALPING BUY (PE ${patternType} — Nifty dropped -${redMove.toFixed(1)} pts below green open ${prevCandle.open}; premium +${(((currentOptionLtp / base!) - 1) * 100).toFixed(1)}% off ₹${base!.toFixed(1)}) at ₹${currentOptionLtp.toFixed(2)} at ${currentTime}`;

        console.log(`[scalping-watchdog] Triggering BUY for ${t.symbol} — ${logMsg}`);
        if (waitingTrades.some((w) => w.symbol === t.symbol)) {
          activateWaitingTrade(t.symbol, String(currentOptionLtp), logMsg);
        } else {
          updateActiveTradeBuy(t.symbol, String(currentOptionLtp), logMsg, true);
        }

        lastScalpCandleTime = candleTime;
        break;
      }
    }
  } else if (elapsedSec >= 20 && elapsedSec <= 30) {
    watchDippedBelowPE = true;
  }
}

// ─── Pivot-zone room veto (continuation strategies) ───
// Zones = today's floor-pivot levels (computed from the previous trading
// day's OHLC) widened by pivotZoneWidthAtr × ATR(14). A continuation entry is
// skipped when its trigger sits inside a zone or has less than
// pivotZoneRoomAtr × ATR of clear space before the nearest zone edge in the
// trade direction — i.e. the move would run straight into a
// support/resistance wall. Needs prev-day candles + ≥14 candles for ATR;
// without them the gate stays inoperative rather than blind-blocking.

// Cached per trading day so the feed's rolling 700-candle cap can't clip
// yesterday's opening high/low later in the session.
let pivotPrevDayCache: { today: string; ohlc: { date: string; high: number; low: number; close: number } } | null = null;

function niftyPrevDayOhlc(
  candles: { time: string | number; high: number; low: number; close: number }[],
  today: string
): { date: string; high: number; low: number; close: number } | null {
  if (pivotPrevDayCache?.today === today) return pivotPrevDayCache.ohlc;
  const days = new Map<string, { high: number; low: number; close: number }>();
  for (const c of candles) {
    const date = String(c.time).slice(0, 10);
    if (date >= today) continue;
    // Session candles only (09:00–15:29) — after-close candles carry the
    // post-close value and would corrupt the previous-day close.
    const hm = String(c.time).slice(11, 16);
    if (hm < "09:00" || hm > "15:29") continue;
    const d = days.get(date);
    if (!d) days.set(date, { high: c.high, low: c.low, close: c.close });
    else { d.high = Math.max(d.high, c.high); d.low = Math.min(d.low, c.low); d.close = c.close; }
  }
  const dates = [...days.keys()].sort();
  if (dates.length === 0) return null;
  const prevDate = dates[dates.length - 1];
  const ohlc = { date: prevDate, ...days.get(prevDate)! };
  pivotPrevDayCache = { today, ohlc };
  return ohlc;
}

function niftyPivotLevels(prev: { high: number; low: number; close: number }): { name: string; price: number }[] {
  const { high: H, low: L, close: C } = prev;
  const pp = (H + L + C) / 3;
  return [
    { name: "P", price: pp },
    { name: "R1", price: 2 * pp - L },
    { name: "R2", price: pp + (H - L) },
    { name: "R3", price: H + 2 * (pp - L) },
    { name: "S1", price: 2 * pp - H },
    { name: "S2", price: pp - (H - L) },
    { name: "S3", price: L - 2 * (H - pp) },
  ];
}

function niftyAtr14(candles: { high: number; low: number; close: number }[]): number | null {
  const period = 14;
  if (candles.length < period) return null;
  let atr = 0;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const pc = i > 0 ? candles[i - 1].close : c.close;
    const tr = Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
    if (i < period) { atr += tr; if (i === period - 1) atr /= period; }
    else atr = (atr * (period - 1) + tr) / period;
  }
  return atr;
}

// null = clear to enter; string = veto reason for the log line.
function pivotZoneVetoReason(
  trigger: number,
  dir: "CE" | "PE",
  allCandles: { time: string | number; high: number; low: number; close: number }[],
  liveCandleTime: string
): string | null {
  if (pivotZoneRoomAtr <= 0) return null; // gate disabled
  const candles = allCandles.filter((c) => c.high > c.low); // drop flat gap-filler candles
  const prev = niftyPrevDayOhlc(candles, liveCandleTime.slice(0, 10));
  const atr = niftyAtr14(candles);
  if (!prev || atr == null || atr <= 0) return null;
  const width = atr * pivotZoneWidthAtr;
  const need = atr * pivotZoneRoomAtr;
  let nearestEdge = dir === "CE" ? Infinity : -Infinity;
  let nearestName = "";
  for (const lvl of niftyPivotLevels(prev)) {
    const lo = lvl.price - width;
    const hi = lvl.price + width;
    if (trigger >= lo && trigger <= hi) {
      return `${lvl.name} zone (${lvl.price.toFixed(1)} ±${width.toFixed(1)}) contains trigger ${trigger.toFixed(1)}`;
    }
    if (dir === "CE") {
      if (lo >= trigger && lo < nearestEdge) { nearestEdge = lo; nearestName = lvl.name; }
    } else {
      if (hi <= trigger && hi > nearestEdge) { nearestEdge = hi; nearestName = lvl.name; }
    }
  }
  const room = dir === "CE" ? nearestEdge - trigger : trigger - nearestEdge;
  if (Number.isFinite(room) && room < need) {
    return `${nearestName} zone edge only ${room.toFixed(1)} pts ${dir === "CE" ? "above" : "below"} trigger ${trigger.toFixed(1)} (need ≥ ${need.toFixed(1)})`;
  }
  return null;
}

// ─── MACD momentum gate (shared by TREND SCALP + TREND JUMP) ───
// CE entries need MACD above its signal line — bullish momentum. PE mirrors
// below. Repeated MACD/signal sign flips inside the lookback = tangled lines
// = sideways → skip either way.
// Computed on completed NIFTY candles; insufficient data → inactive (no block).
const MACD_FAST = 12;
const MACD_SLOW = 26;
const MACD_SIGNAL = 9;
const SCALP_TANGLE_LOOKBACK = 6; // candles scanned for line crossovers
const SCALP_TANGLE_MAX_FLIPS = 1; // more flips than this = sideways

function macdVetoReason(dir: "CE" | "PE", completedCandles: { close: number }[]): string | null {
  const closes = completedCandles.map((c) => c.close);
  if (closes.length < MACD_SLOW + MACD_SIGNAL) return null;
  const eFast = calculateEMA(closes, MACD_FAST);
  const eSlow = calculateEMA(closes, MACD_SLOW);
  const fastOff = MACD_FAST - 1;
  const slowOff = MACD_SLOW - 1;
  const macdVals: number[] = [];
  for (let i = slowOff; i < closes.length; i++) {
    macdVals.push(eFast[i - fastOff] - eSlow[i - slowOff]);
  }
  const sigOff = MACD_SIGNAL - 1;
  const sigVals = calculateEMA(macdVals, MACD_SIGNAL);
  if (sigVals.length === 0) return null;
  const macdNow = macdVals[macdVals.length - 1];
  const sigNow = sigVals[sigVals.length - 1];
  if (!Number.isFinite(macdNow) || !Number.isFinite(sigNow)) return null;

  const ok = dir === "CE" ? macdNow > sigNow : macdNow < sigNow;
  if (!ok) {
    return `MACD not ${dir === "CE" ? "bullish" : "bearish"} (macd ${macdNow.toFixed(1)} vs signal ${sigNow.toFixed(1)})`;
  }

  let flips = 0;
  const start = Math.max(sigOff + 1, macdVals.length - SCALP_TANGLE_LOOKBACK);
  let prevDiff = macdVals[start - 1] - sigVals[start - 1 - sigOff];
  for (let j = start; j < macdVals.length; j++) {
    const diff = macdVals[j] - sigVals[j - sigOff];
    if ((diff > 0 && prevDiff < 0) || (diff < 0 && prevDiff > 0)) flips++;
    if (diff !== 0) prevDiff = diff;
  }
  if (flips > SCALP_TANGLE_MAX_FLIPS) {
    return `MACD tangled — ${flips} line crossovers in last ${SCALP_TANGLE_LOOKBACK} candles (sideways)`;
  }
  return null;
}

// Same sideways rule on the strategy EMAs: EMA5 crossing EMA15 back and forth
// inside the lookback = the "trend" itself is weaving → skip either direction.
// Computed on completed candles; insufficient data → inactive (no block).
function emaTangleVetoReason(completedCandles: { close: number }[]): string | null {
  const closes = completedCandles.map((c) => c.close);
  const n = closes.length;
  if (n < TREND_EMA_SLOW + SCALP_TANGLE_LOOKBACK + 1) return null;
  const fast = calculateEMA(closes, TREND_EMA_FAST);
  const slow = calculateEMA(closes, TREND_EMA_SLOW);
  // diff at price index i = fast[i-(FAST-1)] − slow[i-(SLOW-1)]
  let flips = 0;
  for (let i = n - 1; i > n - 1 - SCALP_TANGLE_LOOKBACK; i--) {
    const d0 = fast[i - (TREND_EMA_FAST - 1)] - slow[i - (TREND_EMA_SLOW - 1)];
    const d1 = fast[i - 1 - (TREND_EMA_FAST - 1)] - slow[i - 1 - (TREND_EMA_SLOW - 1)];
    if ((d0 > 0 && d1 < 0) || (d0 < 0 && d1 > 0)) flips++;
  }
  if (flips > SCALP_TANGLE_MAX_FLIPS) {
    return `EMA${TREND_EMA_FAST}/EMA${TREND_EMA_SLOW} tangled — ${flips} crossovers in last ${SCALP_TANGLE_LOOKBACK} candles (sideways)`;
  }
  return null;
}

// ─── Trend-Following Scalp Engine ───
// NIFTY EMA5/EMA15 pullback-continuation: a counter-trend candle arms a break
// level; when the next candles break it and hold, buy the resumption. All
// pattern logic is on real NIFTY candles — the option only confirms via a %
// move off the premium recorded when the setup candle closed.
const TREND_EMA_FAST = 5;
const TREND_EMA_SLOW = 15;
const TREND_BREAK_MIN_SEC = 5;
const TREND_BREAK_MAX_SEC = 30;
const TREND_BREAK_BUFFER_PTS = 5;

function checkTrendScalpWatchdog(ltpMap: Record<string, number>) {
  if (!watchdogEnabled || !scalpingEnabled || !trendScalpEnabled) return;

  const watchList = [
    ...waitingTrades.filter((t) => scalpingSymbols[t.symbol] !== false && scalpTimeOk(t)),
    ...activeTrades.filter((t) => t.status === "ACTIVE" && !t.inPosition && scalpingSymbols[t.symbol] !== false && scalpTimeOk(t)),
  ];
  if (watchList.length === 0) return;

  const niftyState = getNiftyCandleState();
  const { prevCandle, currentCandle, completedCandles } = niftyState;
  const niftyLtp = niftyState.ltp;
  if (!prevCandle || !currentCandle) return;
  if (!Number.isFinite(niftyLtp) || niftyLtp <= 0) return;

  const candleTime = String(currentCandle.time);
  const now = new Date();
  const elapsedSec = now.getSeconds();
  const currentTime = now.toLocaleTimeString("en-GB", { hour12: false });

  // Tick-fresh EMAs — live LTP appended as the in-progress close
  const closes = [...completedCandles.map((c) => c.close), niftyLtp];
  const emaFastArr = calculateEMA(closes, TREND_EMA_FAST);
  const emaSlowArr = calculateEMA(closes, TREND_EMA_SLOW);
  const emaFast = emaFastArr[emaFastArr.length - 1];
  const emaSlow = emaSlowArr[emaSlowArr.length - 1];
  if (!Number.isFinite(emaFast) || !Number.isFinite(emaSlow)) {
    if (trendArmCE || trendArmPE) {
      trendArmCE = null;
      trendArmPE = null;
      trendHoldStartCE = null;
      trendHoldStartPE = null;
    }
    return; // insufficient NIFTY history to warm EMA15
  }
  const bullAlign = emaFast > emaSlow;
  const bearAlign = emaFast < emaSlow;
  if (!bullAlign) { trendArmCE = null; trendHoldStartCE = null; }
  if (!bearAlign) { trendArmPE = null; trendHoldStartPE = null; }

  // Candle rollover: reset per-candle trackers, then arm on the just-closed
  // candle if it was a counter-trend candle (latest pullback owns the level).
  if (lastTrendSeenCandleTime !== candleTime) {
    lastTrendSeenCandleTime = candleTime;
    trendLiveLow = Infinity;
    trendLiveHigh = -Infinity;
    trendHoldStartCE = null;
    trendHoldStartPE = null;

    const setupBody = Math.abs(prevCandle.close - prevCandle.open);
    if (setupBody >= trendScalpMinHealthyBody) {
      if (bullAlign && prevCandle.close < prevCandle.open) {
        const veto = pivotZoneVetoReason(prevCandle.high, "CE", completedCandles, candleTime)
          || (scalpMacdFilterEnabled ? macdVetoReason("CE", completedCandles) : null)
          || (scalpMacdFilterEnabled ? emaTangleVetoReason(completedCandles) : null);
        if (veto) {
          trendArmCE = null; // latest pullback owns the level — don't fall back to a stale one
          const skipLog = `TREND SCALP setup skipped — ${veto}`;
          console.log(`[trend-scalp] ${skipLog}`);
          for (const t of watchList) {
            if (!t.symbol.endsWith("CE")) continue;
            if (waitingTrades.some((w) => w.symbol === t.symbol)) addLogToWaiting(t.symbol, skipLog);
            else addLogToActive(t.symbol, skipLog);
          }
        } else {
          const baseline: Record<string, number> = {};
          for (const t of watchList) {
            if (!t.symbol.endsWith("CE")) continue;
            const p = ltpMap[t.symbol];
            if (Number.isFinite(p) && p > 0) baseline[t.symbol] = p;
          }
          trendArmCE = { setupTime: String(prevCandle.time), level: prevCandle.high, baseline };
        }
      }
      if (bearAlign && prevCandle.close > prevCandle.open) {
        const veto = pivotZoneVetoReason(prevCandle.low, "PE", completedCandles, candleTime)
          || (scalpMacdFilterEnabled ? macdVetoReason("PE", completedCandles) : null)
          || (scalpMacdFilterEnabled ? emaTangleVetoReason(completedCandles) : null);
        if (veto) {
          trendArmPE = null; // latest pullback owns the level — don't fall back to a stale one
          const skipLog = `TREND SCALP setup skipped — ${veto}`;
          console.log(`[trend-scalp] ${skipLog}`);
          for (const t of watchList) {
            if (!t.symbol.endsWith("PE")) continue;
            if (waitingTrades.some((w) => w.symbol === t.symbol)) addLogToWaiting(t.symbol, skipLog);
            else addLogToActive(t.symbol, skipLog);
          }
        } else {
          const baseline: Record<string, number> = {};
          for (const t of watchList) {
            if (!t.symbol.endsWith("PE")) continue;
            const p = ltpMap[t.symbol];
            if (Number.isFinite(p) && p > 0) baseline[t.symbol] = p;
          }
          trendArmPE = { setupTime: String(prevCandle.time), level: prevCandle.low, baseline };
        }
      }
    }
  }

  // Track the live candle's price extremes — body edge = open ↔ farthest tick
  if (niftyLtp < trendLiveLow) trendLiveLow = niftyLtp;
  if (niftyLtp > trendLiveHigh) trendLiveHigh = niftyLtp;

  if (lastTrendScalpCandleTime === candleTime) return; // already fired this candle

  // EMA15 veto — relaxed: only the entry candle's BODY reaching the slow mean
  // cancels (open-to-farthest-tick edge). Wick pokes through EMA15 are allowed.
  const trendBodyLow = Math.min(currentCandle.open, trendLiveLow);
  const trendBodyHigh = Math.max(currentCandle.open, trendLiveHigh);
  if (trendArmCE && trendBodyLow <= emaSlow) {
    const cancelLog = `TREND SCALP setup cancelled — live candle body touched EMA${TREND_EMA_SLOW} (${emaSlow.toFixed(1)})`;
    console.log(`[trend-scalp] ${cancelLog}`);
    for (const t of watchList) {
      if (!t.symbol.endsWith("CE")) continue;
      if (waitingTrades.some((w) => w.symbol === t.symbol)) addLogToWaiting(t.symbol, cancelLog);
      else addLogToActive(t.symbol, cancelLog);
    }
    trendArmCE = null;
    trendHoldStartCE = null;
  }
  if (trendArmPE && trendBodyHigh >= emaSlow) {
    const cancelLog = `TREND SCALP setup cancelled — live candle body touched EMA${TREND_EMA_SLOW} (${emaSlow.toFixed(1)})`;
    console.log(`[trend-scalp] ${cancelLog}`);
    for (const t of watchList) {
      if (!t.symbol.endsWith("PE")) continue;
      if (waitingTrades.some((w) => w.symbol === t.symbol)) addLogToWaiting(t.symbol, cancelLog);
      else addLogToActive(t.symbol, cancelLog);
    }
    trendArmPE = null;
    trendHoldStartPE = null;
  }

  // ── CE: uptrend resumption — break above the red setup candle's high ──
  if (trendArmCE && elapsedSec >= TREND_BREAK_MIN_SEC) {
    if (niftyLtp >= trendArmCE.level + TREND_BREAK_BUFFER_PTS) {
      if (trendHoldStartCE == null && elapsedSec <= TREND_BREAK_MAX_SEC) {
        trendHoldStartCE = elapsedSec;
      }
      if (trendHoldStartCE != null && elapsedSec - trendHoldStartCE >= trendScalpHoldSec) {
        for (const t of watchList) {
          if (!t.symbol.endsWith("CE")) continue;
          const hist = symbolPriceHistory[t.symbol] || [];
          const optLtp = ltpMap[t.symbol] ?? (hist.length > 0 ? hist[hist.length - 1] : NaN);
          if (!Number.isFinite(optLtp) || optLtp <= 0) continue;
          if (hist.length >= 2 && optLtp < hist[hist.length - 2]) continue;

          const base = trendArmCE.baseline[t.symbol];
          const need = Number.isFinite(base) ? base * (1 + scalpingPremiumConfirmPct / 100) : Infinity;
          if (optLtp < need) {
            const reason = !Number.isFinite(base)
              ? "no premium baseline at setup close"
              : `premium +${(((optLtp / base) - 1) * 100).toFixed(1)}% vs need +${scalpingPremiumConfirmPct}%`;
            console.log(`[trend-scalp] ${t.symbol} skipped — option not confirming (${reason})`);
            const skipLog = `TREND SCALP skipped — option not confirming (${reason})`;
            if (waitingTrades.some((w) => w.symbol === t.symbol)) addLogToWaiting(t.symbol, skipLog);
            else addLogToActive(t.symbol, skipLog);
            continue;
          }

          const logMsg = `WATCHDOG TREND SCALPING BUY (CE — NIFTY uptrend EMA${TREND_EMA_FAST} ${emaFast.toFixed(1)} > EMA${TREND_EMA_SLOW} ${emaSlow.toFixed(1)}; break +${TREND_BREAK_BUFFER_PTS} pts above ${trendArmCE.level.toFixed(1)} held ${elapsedSec - trendHoldStartCE}s; premium +${(((optLtp / base) - 1) * 100).toFixed(1)}% off ₹${base.toFixed(1)}) at ₹${optLtp.toFixed(2)} at ${currentTime}`;
          console.log(`[trend-scalp] Triggering BUY for ${t.symbol} — ${logMsg}`);
          if (waitingTrades.some((w) => w.symbol === t.symbol)) {
            activateWaitingTrade(t.symbol, String(optLtp), logMsg);
          } else {
            updateActiveTradeBuy(t.symbol, String(optLtp), logMsg, true);
          }
          lastTrendScalpCandleTime = candleTime;
          trendArmCE = null;
          trendHoldStartCE = null;
          break;
        }
      }
    } else {
      trendHoldStartCE = null; // fell back below the buffered level — hold resets
    }
  }

  // ── PE: downtrend resumption — break below the green setup candle's low ──
  if (trendArmPE && elapsedSec >= TREND_BREAK_MIN_SEC) {
    if (niftyLtp <= trendArmPE.level - TREND_BREAK_BUFFER_PTS) {
      if (trendHoldStartPE == null && elapsedSec <= TREND_BREAK_MAX_SEC) {
        trendHoldStartPE = elapsedSec;
      }
      if (trendHoldStartPE != null && elapsedSec - trendHoldStartPE >= trendScalpHoldSec) {
        for (const t of watchList) {
          if (!t.symbol.endsWith("PE")) continue;
          const hist = symbolPriceHistory[t.symbol] || [];
          const optLtp = ltpMap[t.symbol] ?? (hist.length > 0 ? hist[hist.length - 1] : NaN);
          if (!Number.isFinite(optLtp) || optLtp <= 0) continue;
          if (hist.length >= 2 && optLtp < hist[hist.length - 2]) continue;

          const base = trendArmPE.baseline[t.symbol];
          const need = Number.isFinite(base) ? base * (1 + scalpingPremiumConfirmPct / 100) : Infinity;
          if (optLtp < need) {
            const reason = !Number.isFinite(base)
              ? "no premium baseline at setup close"
              : `premium +${(((optLtp / base) - 1) * 100).toFixed(1)}% vs need +${scalpingPremiumConfirmPct}%`;
            console.log(`[trend-scalp] ${t.symbol} skipped — option not confirming (${reason})`);
            const skipLog = `TREND SCALP skipped — option not confirming (${reason})`;
            if (waitingTrades.some((w) => w.symbol === t.symbol)) addLogToWaiting(t.symbol, skipLog);
            else addLogToActive(t.symbol, skipLog);
            continue;
          }

          const logMsg = `WATCHDOG TREND SCALPING BUY (PE — NIFTY downtrend EMA${TREND_EMA_FAST} ${emaFast.toFixed(1)} < EMA${TREND_EMA_SLOW} ${emaSlow.toFixed(1)}; break −${TREND_BREAK_BUFFER_PTS} pts below ${trendArmPE.level.toFixed(1)} held ${elapsedSec - trendHoldStartPE}s; premium +${(((optLtp / base) - 1) * 100).toFixed(1)}% off ₹${base.toFixed(1)}) at ₹${optLtp.toFixed(2)} at ${currentTime}`;
          console.log(`[trend-scalp] Triggering BUY for ${t.symbol} — ${logMsg}`);
          if (waitingTrades.some((w) => w.symbol === t.symbol)) {
            activateWaitingTrade(t.symbol, String(optLtp), logMsg);
          } else {
            updateActiveTradeBuy(t.symbol, String(optLtp), logMsg, true);
          }
          lastTrendScalpCandleTime = candleTime;
          trendArmPE = null;
          trendHoldStartPE = null;
          break;
        }
      }
    } else {
      trendHoldStartPE = null; // fell back above the buffered level — hold resets
    }
  }
}

// ─── Trend-Jumping Scalp Engine ───
// Setup evaluated at each candle close on the last 3 completed NIFTY candles:
//   CE: all green, closes strictly rising, last two bodies entirely ABOVE
//       EMA15 (min(open,close) > ema), trigger = break above the 3-candle high
//   PE: all red, closes strictly falling, last two bodies entirely BELOW
//       EMA15 (max(open,close) < ema), trigger = break below the 3-candle low
// Plus per-candle: combined wicks < body, and ≥1 body ≥ trendJumpMinHealthyBody.
// Armed only for the immediately-following candle; fires mid-candle the
// moment NIFTY LTP crosses the level — no hold duration required.
const JUMP_CANDLE_COUNT = 3;

// Latched liquidity hold for Trend Jumping (Respect Liquidity).
let jumpLiqHold: LiqHold | null = null;
function jumpLiqBlocked(
  side: "CE" | "PE",
  ltp: number,
  completedCandles: NiftyCandle[],
  candleTime: string,
  watchList: { symbol: string }[]
): boolean {
  if (!trendJumpLiqEnabled) { jumpLiqHold = null; return false; }
  const bucketKey = sumeshBucketStart(candleTime);
  const fiveMin = resampleNifty5Min(completedCandles);
  const tail = fiveMin[fiveMin.length - 1];
  const done = bucketKey && tail && tail.time === bucketKey ? fiveMin.slice(0, -1) : fiveMin;
  const g = liquidityGate(side, ltp, trendJumpLiqBufUp, trendJumpLiqBufDown, done, jumpLiqHold);
  jumpLiqHold = g.hold;
  if (!g.blocked) return false;
  const clearAt = side === "CE" ? g.blockedAt! + trendJumpLiqBufUp : g.blockedAt! - trendJumpLiqBufDown;
  const msg = `TREND JUMP held — liquidity ${side === "CE" ? "swing-high" : "swing-low"} ${g.blockedAt!.toFixed(1)} within −${trendJumpLiqBufDown}/+${trendJumpLiqBufUp} pts of ${ltp.toFixed(1)}; holds until ${clearAt.toFixed(1)}`;
  console.log(`[trend-jump] ${msg}`);
  for (const t of watchList) {
    if (!t.symbol.endsWith(side)) continue;
    if (waitingTrades.some((w) => w.symbol === t.symbol)) addLogToWaiting(t.symbol, msg);
    else addLogToActive(t.symbol, msg);
  }
  return true;
}

function checkTrendJumpWatchdog(ltpMap: Record<string, number>) {
  if (!watchdogEnabled || !scalpingEnabled || !trendJumpEnabled) return;

  const watchList = [
    ...waitingTrades.filter((t) => scalpingSymbols[t.symbol] !== false && scalpTimeOk(t)),
    ...activeTrades.filter((t) => t.status === "ACTIVE" && !t.inPosition && scalpingSymbols[t.symbol] !== false && scalpTimeOk(t)),
  ];
  if (watchList.length === 0) return;

  const niftyState = getNiftyCandleState();
  const { currentCandle, completedCandles } = niftyState;
  const niftyLtp = niftyState.ltp;
  if (!currentCandle) return;
  if (!Number.isFinite(niftyLtp) || niftyLtp <= 0) return;
  if (completedCandles.length < TREND_EMA_SLOW + JUMP_CANDLE_COUNT) return;

  const candleTime = String(currentCandle.time);
  const currentTime = new Date().toLocaleTimeString("en-GB", { hour12: false });

  // Candle rollover: re-evaluate the last 3 completed candles as a setup.
  if (lastJumpSeenCandleTime !== candleTime) {
    lastJumpSeenCandleTime = candleTime;
    jumpArmCE = null;
    jumpArmPE = null;

    const n = completedCandles.length;
    const c1 = completedCandles[n - 3];
    const c2 = completedCandles[n - 2];
    const c3 = completedCandles[n - 1];
    const trio = [c1, c2, c3];

    // Per-candle: combined wicks (both sides) must be less than the body
    const bodiesClean = trio.every((c) => {
      const body = Math.abs(c.close - c.open);
      const wicks = (c.high - Math.max(c.open, c.close)) + (Math.min(c.open, c.close) - c.low);
      return body > 0 && wicks < body;
    });
    const hasBigBody = trio.some((c) => Math.abs(c.close - c.open) >= trendJumpMinHealthyBody);

    // EMA15 aligned per candle index — emaArr[k] covers closes[0..k+14]
    const closes = completedCandles.map((c) => c.close);
    const emaArr = calculateEMA(closes, TREND_EMA_SLOW);
    const ema2 = emaArr[(n - 2) - (TREND_EMA_SLOW - 1)];
    const ema3 = emaArr[(n - 1) - (TREND_EMA_SLOW - 1)];
    const emaOk = Number.isFinite(ema2) && Number.isFinite(ema3);

    const bullRun =
      emaOk &&
      trio.every((c) => c.close > c.open) &&
      c2.close > c1.close && c3.close > c2.close &&
      Math.min(c2.open, c2.close) > ema2 && Math.min(c3.open, c3.close) > ema3;
    const bearRun =
      emaOk &&
      trio.every((c) => c.close < c.open) &&
      c2.close < c1.close && c3.close < c2.close &&
      Math.max(c2.open, c2.close) < ema2 && Math.max(c3.open, c3.close) < ema3;

    if (bodiesClean && hasBigBody && (bullRun || bearRun)) {
      const suffix = bullRun ? "CE" : "PE";
      const trigLevel = bullRun ? Math.max(c1.high, c2.high, c3.high) : Math.min(c1.low, c2.low, c3.low);
      const veto = pivotZoneVetoReason(trigLevel, suffix, completedCandles, candleTime)
        || (scalpMacdFilterEnabled ? macdVetoReason(suffix, completedCandles) : null)
        || (scalpMacdFilterEnabled ? emaTangleVetoReason(completedCandles) : null);
      if (veto) {
        const skipLog = `TREND JUMP setup skipped — ${veto}`;
        console.log(`[trend-jump] ${skipLog}`);
        for (const t of watchList) {
          if (!t.symbol.endsWith(suffix)) continue;
          if (waitingTrades.some((w) => w.symbol === t.symbol)) addLogToWaiting(t.symbol, skipLog);
          else addLogToActive(t.symbol, skipLog);
        }
      } else {
        const baseline: Record<string, number> = {};
        for (const t of watchList) {
          if (!t.symbol.endsWith(suffix)) continue;
          const p = ltpMap[t.symbol];
          if (Number.isFinite(p) && p > 0) baseline[t.symbol] = p;
        }
        const setupTime = String(c3.time);
        if (bullRun) {
          jumpArmCE = { setupTime, level: trigLevel, baseline };
        } else {
          jumpArmPE = { setupTime, level: trigLevel, baseline };
        }
        const armLog = `TREND JUMP armed (${suffix}) — 3 consecutive ${bullRun ? "green above" : "red below"} EMA${TREND_EMA_SLOW} with rising bodies; trigger = break ${bullRun ? "above" : "below"} ${trigLevel.toFixed(1)}`;
        console.log(`[trend-jump] ${armLog}`);
        for (const t of watchList) {
          if (!t.symbol.endsWith(suffix)) continue;
          if (waitingTrades.some((w) => w.symbol === t.symbol)) addLogToWaiting(t.symbol, armLog);
          else addLogToActive(t.symbol, armLog);
        }
      }
    }
  }

  if (lastTrendJumpCandleTime === candleTime) return; // already fired this candle

  // ── CE: break above the 3-candle high → BUY CE (fires on first touch) ──
  if (jumpArmCE && niftyLtp > jumpArmCE.level && !jumpLiqBlocked("CE", niftyLtp, completedCandles, candleTime, watchList)) {
    for (const t of watchList) {
      if (!t.symbol.endsWith("CE")) continue;
      const hist = symbolPriceHistory[t.symbol] || [];
      const optLtp = ltpMap[t.symbol] ?? (hist.length > 0 ? hist[hist.length - 1] : NaN);
      if (!Number.isFinite(optLtp) || optLtp <= 0) continue;
      if (hist.length >= 2 && optLtp < hist[hist.length - 2]) continue;

      const base = jumpArmCE.baseline[t.symbol];
      const need = Number.isFinite(base) ? base * (1 + scalpingPremiumConfirmPct / 100) : Infinity;
      if (optLtp < need) {
        const reason = !Number.isFinite(base)
          ? "no premium baseline at setup close"
          : `premium +${(((optLtp / base) - 1) * 100).toFixed(1)}% vs need +${scalpingPremiumConfirmPct}%`;
        console.log(`[trend-jump] ${t.symbol} skipped — option not confirming (${reason})`);
        const skipLog = `TREND JUMP skipped — option not confirming (${reason})`;
        if (waitingTrades.some((w) => w.symbol === t.symbol)) addLogToWaiting(t.symbol, skipLog);
        else addLogToActive(t.symbol, skipLog);
        continue;
      }

      const logMsg = `WATCHDOG JUMPING SCALPING BUY (CE — 3 consecutive green above EMA${TREND_EMA_SLOW}; break above ${jumpArmCE.level.toFixed(1)} at ${niftyLtp.toFixed(1)}; premium +${(((optLtp / base) - 1) * 100).toFixed(1)}% off ₹${base.toFixed(1)}) at ₹${optLtp.toFixed(2)} at ${currentTime}`;
      console.log(`[trend-jump] Triggering BUY for ${t.symbol} — ${logMsg}`);
      if (waitingTrades.some((w) => w.symbol === t.symbol)) {
        activateWaitingTrade(t.symbol, String(optLtp), logMsg);
      } else {
        updateActiveTradeBuy(t.symbol, String(optLtp), logMsg, true);
      }
      lastTrendJumpCandleTime = candleTime;
      jumpArmCE = null;
      jumpArmPE = null;
      jumpLiqHold = null;
      break;
    }
  }

  // ── PE: break below the 3-candle low → BUY PE (fires on first touch) ──
  if (jumpArmPE && niftyLtp < jumpArmPE.level && !jumpLiqBlocked("PE", niftyLtp, completedCandles, candleTime, watchList)) {
    for (const t of watchList) {
      if (!t.symbol.endsWith("PE")) continue;
      const hist = symbolPriceHistory[t.symbol] || [];
      const optLtp = ltpMap[t.symbol] ?? (hist.length > 0 ? hist[hist.length - 1] : NaN);
      if (!Number.isFinite(optLtp) || optLtp <= 0) continue;
      if (hist.length >= 2 && optLtp < hist[hist.length - 2]) continue;

      const base = jumpArmPE.baseline[t.symbol];
      const need = Number.isFinite(base) ? base * (1 + scalpingPremiumConfirmPct / 100) : Infinity;
      if (optLtp < need) {
        const reason = !Number.isFinite(base)
          ? "no premium baseline at setup close"
          : `premium +${(((optLtp / base) - 1) * 100).toFixed(1)}% vs need +${scalpingPremiumConfirmPct}%`;
        console.log(`[trend-jump] ${t.symbol} skipped — option not confirming (${reason})`);
        const skipLog = `TREND JUMP skipped — option not confirming (${reason})`;
        if (waitingTrades.some((w) => w.symbol === t.symbol)) addLogToWaiting(t.symbol, skipLog);
        else addLogToActive(t.symbol, skipLog);
        continue;
      }

      const logMsg = `WATCHDOG JUMPING SCALPING BUY (PE — 3 consecutive red below EMA${TREND_EMA_SLOW}; break below ${jumpArmPE.level.toFixed(1)} at ${niftyLtp.toFixed(1)}; premium +${(((optLtp / base) - 1) * 100).toFixed(1)}% off ₹${base.toFixed(1)}) at ₹${optLtp.toFixed(2)} at ${currentTime}`;
      console.log(`[trend-jump] Triggering BUY for ${t.symbol} — ${logMsg}`);
      if (waitingTrades.some((w) => w.symbol === t.symbol)) {
        activateWaitingTrade(t.symbol, String(optLtp), logMsg);
      } else {
        updateActiveTradeBuy(t.symbol, String(optLtp), logMsg, true);
      }
      lastTrendJumpCandleTime = candleTime;
      jumpArmCE = null;
      jumpArmPE = null;
      jumpLiqHold = null;
      break;
    }
  }
}

// ─── Labhesh Scalp Engine ───
// 5-min NIFTY breakout: when the live 5-min candle breaks above the highest
// high (wick included) of the previous labheshLookback completed 5-min candles
// by labheshBreakPts points → BUY CE; a break below the lowest low by the same
// margin → BUY PE. Either way the level must hold for labheshSustainSec
// seconds. Fires once per 5-min candle; option confirms via premium % off the
// baseline recorded when the live candle opened.
type LabheshArm = { bucketTime: string; refHigh: number; refLow: number; trigUp: number; trigDn: number; baseline: Record<string, number> };
let labheshArm: LabheshArm | null = null;
let labheshSustainStart: number | null = null;
let labheshSustainSide: "CE" | "PE" | null = null;
let lastLabheshSeenBucket = "";
// After a BUY, stay disarmed until an opposite-colour 5-min candle completes.
let labheshCooldown: { side: "CE" | "PE"; bucket: string } | null = null;
let lastLabheshFiredBucket = "";

function checkLabheshScalpWatchdog(ltpMap: Record<string, number>) {
  if (!watchdogEnabled || !scalpingEnabled || !labheshEnabled) return;

  const watchList = [
    ...waitingTrades.filter((t) => scalpingSymbols[t.symbol] !== false && scalpTimeOk(t)),
    ...activeTrades.filter((t) => t.status === "ACTIVE" && !t.inPosition && scalpingSymbols[t.symbol] !== false && scalpTimeOk(t)),
  ];
  if (watchList.length === 0) return;

  const niftyState = getNiftyCandleState();
  const { currentCandle, completedCandles } = niftyState;
  const niftyLtp = niftyState.ltp;
  if (!currentCandle) return;
  if (!Number.isFinite(niftyLtp) || niftyLtp <= 0) return;

  const currentTime = new Date().toLocaleTimeString("en-GB", { hour12: false });

  const bucketKey = sumeshBucketStart(String(currentCandle.time));
  if (!bucketKey) return;

  const fiveMin = resampleNifty5Min(completedCandles);
  const tailBar = fiveMin[fiveMin.length - 1];
  const completedFiveMin = tailBar && tailBar.time === bucketKey ? fiveMin.slice(0, -1) : fiveMin;
  if (completedFiveMin.length < 1) return;

  const logSym = (sym: string, msg: string) => {
    if (waitingTrades.some((w) => w.symbol === sym)) addLogToWaiting(sym, msg);
    else addLogToActive(sym, msg);
  };

  // Bucket rollover — arm the live candle against the lookback high/low.
  if (lastLabheshSeenBucket !== bucketKey) {
    lastLabheshSeenBucket = bucketKey;
    labheshArm = null;
    labheshLiqHold = null;
    labheshSustainStart = null;
    labheshSustainSide = null;

    // Cooldown: after a BUY, no re-arm until an opposite-colour candle completes.
    if (labheshCooldown) {
      const startIdx = completedFiveMin.findIndex((b) => b.time >= labheshCooldown!.bucket);
      const cooled = startIdx >= 0 && completedFiveMin.slice(startIdx).some((b) =>
        labheshCooldown!.side === "CE" ? b.close < b.open : b.close > b.open);
      if (cooled) labheshCooldown = null;
    }
    if (labheshCooldown) return;

    const lookBars = completedFiveMin.slice(-labheshLookback);
    const refHigh = Math.max(...lookBars.map((b) => b.high));
    const refLow = Math.min(...lookBars.map((b) => b.low));
    const trigUp = refHigh + labheshBreakPts;
    const trigDn = refLow - labheshBreakPts;
    const baseline: Record<string, number> = {};
    for (const t of watchList) {
      const p = ltpMap[t.symbol];
      if (Number.isFinite(p) && p > 0) baseline[t.symbol] = p;
    }
    labheshArm = { bucketTime: bucketKey, refHigh, refLow, trigUp, trigDn, baseline };
    const armLog = `LABHESH SCALP armed — break ${lookBars.length}-candle high ${refHigh.toFixed(1)} by +${labheshBreakPts} pts → ${trigUp.toFixed(1)} (CE) or low ${refLow.toFixed(1)} by −${labheshBreakPts} pts → ${trigDn.toFixed(1)} (PE), sustained ${labheshSustainSec}s`;
    console.log(`[labhesh-scalp] ${armLog}`);
    for (const t of watchList) logSym(t.symbol, armLog);
  }

  if (!labheshArm || labheshArm.bucketTime !== bucketKey) return;
  if (lastLabheshFiredBucket === bucketKey) return;

  // Sustain check — timer resets whenever LTP comes back inside the band or
  // flips to the other side.
  const sideNow = niftyLtp >= labheshArm.trigUp ? "CE" as const : niftyLtp <= labheshArm.trigDn ? "PE" as const : null;
  if (!sideNow) {
    labheshSustainStart = null;
    labheshSustainSide = null;
    return;
  }
  if (labheshSustainSide !== sideNow) {
    labheshSustainSide = sideNow;
    labheshSustainStart = Date.now();
  }
  if (Date.now() - labheshSustainStart! < labheshSustainSec * 1000) return;

  // Liquidity respect — same ±buf hold rule as Sumesh.
  if (labheshLiqEnabled) {
    const g = liquidityGate(sideNow, niftyLtp, labheshLiqBufUp,
      labheshLiqBufDown, completedFiveMin, labheshLiqHold);
    labheshLiqHold = g.hold;
    if (g.blocked) {
      const clearAt = sideNow === "CE" ? g.blockedAt! + labheshLiqBufUp : g.blockedAt! - labheshLiqBufDown;
      const msg = `LABHESH SCALP held — liquidity ${sideNow === "CE" ? "swing-high" : "swing-low"} ${g.blockedAt!.toFixed(1)} within −${labheshLiqBufDown}/+${labheshLiqBufUp} pts of ${niftyLtp.toFixed(1)}; holds until ${clearAt.toFixed(1)}`;
      console.log(`[labhesh-scalp] ${msg}`);
      for (const t of watchList) {
        if (t.symbol.endsWith(sideNow)) logSym(t.symbol, msg);
      }
      return;
    }
  }

  for (const t of watchList) {
    if (!t.symbol.endsWith(sideNow)) continue;
    const hist = symbolPriceHistory[t.symbol] || [];
    const optLtp = ltpMap[t.symbol] ?? (hist.length > 0 ? hist[hist.length - 1] : NaN);
    if (!Number.isFinite(optLtp) || optLtp <= 0) continue;
    if (hist.length >= 2 && optLtp < hist[hist.length - 2]) continue;

    const base = labheshArm.baseline[t.symbol];
    const need = Number.isFinite(base) ? base * (1 + scalpingPremiumConfirmPct / 100) : Infinity;
    if (optLtp < need) {
      const reason = !Number.isFinite(base)
        ? "no premium baseline at candle open"
        : `premium +${(((optLtp / base) - 1) * 100).toFixed(1)}% vs need +${scalpingPremiumConfirmPct}%`;
      console.log(`[labhesh-scalp] ${t.symbol} skipped — option not confirming (${reason})`);
      logSym(t.symbol, `LABHESH SCALP skipped — option not confirming (${reason})`);
      continue;
    }

    const brokeWhat = sideNow === "CE"
      ? `broke ${labheshLookback}-candle high ${labheshArm.refHigh.toFixed(1)} by +${labheshBreakPts} pts`
      : `broke ${labheshLookback}-candle low ${labheshArm.refLow.toFixed(1)} by −${labheshBreakPts} pts`;
    const logMsg = `WATCHDOG LABHESH SCALPING BUY (${sideNow} — live candle ${brokeWhat}, sustained ${labheshSustainSec}s at ${niftyLtp.toFixed(1)}; premium +${(((optLtp / base) - 1) * 100).toFixed(1)}% off ₹${base.toFixed(1)}) at ₹${optLtp.toFixed(2)} at ${currentTime}`;
    console.log(`[labhesh-scalp] Triggering BUY for ${t.symbol} — ${logMsg}`);
    if (waitingTrades.some((w) => w.symbol === t.symbol)) {
      activateWaitingTrade(t.symbol, String(optLtp), logMsg);
    } else {
      updateActiveTradeBuy(t.symbol, String(optLtp), logMsg, true);
    }
    lastLabheshFiredBucket = bucketKey;
    labheshCooldown = { side: sideNow, bucket: bucketKey };
    labheshArm = null;
    labheshLiqHold = null;
    break;
  }
}

// ─── Burst Entry Engine ───
// 1-min NIFTY velocity scalp: within the live 1-min candle, any stretch
// (from any point of its life, tick prices only — no wicks) where the price
// moves burstMinBody pts within minBody×rateSec/ratePts seconds qualifies.
// The next burstNextPts pts must then arrive at that measured pace or
// faster — but never needs to beat 1 pt/sec → BUY in the candle's direction.
// Fires once per 1-min candle. Option confirms via premium % off its price
// at the moment leg-1 qualified.
type BurstState = { bucket: string; side: "CE" | "PE"; open: number; leg1Ms: number; bucketStartMs: number; baseline: Record<string, number> };
let burstState: BurstState | null = null;
let burstTicks: { ms: number; p: number }[] = [];
let lastBurstSeenBucket = "";
let lastBurstFiredBucket = "";

function checkBurstScalpWatchdog(ltpMap: Record<string, number>) {
  if (!watchdogEnabled || !scalpingEnabled || !burstEnabled) return;

  const watchList = [
    ...waitingTrades.filter((t) => scalpingSymbols[t.symbol] !== false && scalpTimeOk(t)),
    ...activeTrades.filter((t) => t.status === "ACTIVE" && !t.inPosition && scalpingSymbols[t.symbol] !== false && scalpTimeOk(t)),
  ];
  if (watchList.length === 0) return;

  const niftyState = getNiftyCandleState();
  const { currentCandle, completedCandles } = niftyState;
  const niftyLtp = niftyState.ltp;
  if (!currentCandle) return;
  if (!Number.isFinite(niftyLtp) || niftyLtp <= 0) return;
  const liveOpen = currentCandle.open;
  if (!Number.isFinite(liveOpen)) return;

  const currentTime = new Date().toLocaleTimeString("en-GB", { hour12: false });
  const bucketKey = String(currentCandle.time);

  const logSym = (sym: string, msg: string) => {
    if (waitingTrades.some((w) => w.symbol === sym)) addLogToWaiting(sym, msg);
    else addLogToActive(sym, msg);
  };

  // Bucket rollover — reset per-candle state and the tick window.
  if (lastBurstSeenBucket !== bucketKey) {
    lastBurstSeenBucket = bucketKey;
    burstState = null;
    burstTicks = [];
  }
  // Leg 1 — any stretch inside the live candle where the price moved
  // burstMinBody pts within minBody×rateSec/ratePts seconds, measured
  // between tick prices (no wicks). Direction sets the trade side.
  if (!burstState) {
    const nowMs = Date.now();
    const winMs = burstMinBody * burstRateSec / burstRatePts * 1000;
    let ref: { ms: number; p: number } | null = null;
    for (const t of burstTicks) {
      const dt = nowMs - t.ms;
      if (dt <= 0 || dt > winMs) continue;
      if (Math.abs(niftyLtp - t.p) >= burstMinBody) { ref = t; break; }
    }
    burstTicks.push({ ms: nowMs, p: niftyLtp });
    if (!ref) return;
    const side = niftyLtp > ref.p ? ("CE" as const) : ("PE" as const);
    const leg1Ms = nowMs;
    const dir = side === "CE" ? 1 : -1;
    const requiredPace = Math.min(burstMinBody / (leg1Ms - ref.ms), 1 / 1000);
    const allowedLeg2Sec = burstNextPts / (requiredPace * 1000);
    const baseline: Record<string, number> = {};
    for (const t of watchList) {
      if (!t.symbol.endsWith(side)) continue;
      const p = ltpMap[t.symbol];
      if (Number.isFinite(p) && p > 0) baseline[t.symbol] = p;
    }
    burstState = { bucket: bucketKey, side, open: ref.p, leg1Ms, bucketStartMs: ref.ms, baseline };
    const trigLevel = ref.p + dir * (burstMinBody + burstNextPts);
    const armLog = `BURST SCALP armed (${side}) — price moved ${burstMinBody} pts in ${(leg1Ms - ref.ms) / 1000}s; next ${burstNextPts} pts within ~${Math.ceil(allowedLeg2Sec)}s → ${trigLevel.toFixed(1)}`;
    console.log(`[burst-scalp] ${armLog}`);
    for (const t of watchList) {
      if (t.symbol.endsWith(side)) logSym(t.symbol, armLog);
    }
    return;
  }

  if (burstState.bucket !== bucketKey) return;
  if (lastBurstFiredBucket === bucketKey) return;

  // Leg 2 — +burstNextPts more, at leg-1 pace or faster.
  const dir = burstState.side === "CE" ? 1 : -1;
  const move = (niftyLtp - burstState.open) * dir;
  if (move < burstMinBody + burstNextPts) return;
  const leg1Pace = burstMinBody / (burstState.leg1Ms - burstState.bucketStartMs);
  const requiredPace = Math.min(leg1Pace, 1 / 1000); // same pace or faster, capped at 1 pt/sec
  const allowedMs = burstNextPts / requiredPace;
  const leg2Ms = Date.now() - burstState.leg1Ms;
  if (leg2Ms > allowedMs) {
    const dieLog = `BURST SCALP expired (${burstState.side}) — +${burstNextPts} pts took ${(leg2Ms / 1000).toFixed(0)}s vs allowed ~${(allowedMs / 1000).toFixed(0)}s`;
    console.log(`[burst-scalp] ${dieLog}`);
    for (const t of watchList) {
      if (t.symbol.endsWith(burstState!.side)) logSym(t.symbol, dieLog);
    }
    burstState = null;
    return;
  }

  for (const t of watchList) {
    if (!t.symbol.endsWith(burstState.side)) continue;
    const hist = symbolPriceHistory[t.symbol] || [];
    const optLtp = ltpMap[t.symbol] ?? (hist.length > 0 ? hist[hist.length - 1] : NaN);
    if (!Number.isFinite(optLtp) || optLtp <= 0) continue;
    if (hist.length >= 2 && optLtp < hist[hist.length - 2]) continue;

    const base = burstState.baseline[t.symbol];
    const need = Number.isFinite(base) ? base * (1 + scalpingPremiumConfirmPct / 100) : Infinity;
    if (optLtp < need) {
      const reason = !Number.isFinite(base)
        ? "no premium baseline at candle open"
        : `premium +${(((optLtp / base) - 1) * 100).toFixed(1)}% vs need +${scalpingPremiumConfirmPct}%`;
      console.log(`[burst-scalp] ${t.symbol} skipped — option not confirming (${reason})`);
      logSym(t.symbol, `BURST SCALP skipped — option not confirming (${reason})`);
      continue;
    }

    const leg1SecStr = ((burstState.leg1Ms - burstState.bucketStartMs) / 1000).toFixed(0);
    const logMsg = `WATCHDOG BURST SCALPING BUY (${burstState.side} — 1-min burst: ${burstMinBody} pts in ${leg1SecStr}s, +${burstNextPts} more in ${(leg2Ms / 1000).toFixed(0)}s at ${niftyLtp.toFixed(1)}; premium +${(((optLtp / base) - 1) * 100).toFixed(1)}% off ₹${base.toFixed(1)}) at ₹${optLtp.toFixed(2)} at ${currentTime}`;
    console.log(`[burst-scalp] Triggering BUY for ${t.symbol} — ${logMsg}`);
    if (waitingTrades.some((w) => w.symbol === t.symbol)) {
      activateWaitingTrade(t.symbol, String(optLtp), logMsg);
    } else {
      updateActiveTradeBuy(t.symbol, String(optLtp), logMsg, true);
    }
    lastBurstFiredBucket = bucketKey;
    burstState = null;
    break;
  }
}

// ─── Main tick: called every 1 second by the server-side setInterval ───



// ─── Sumesh Scalp Engine ───
// 5-minute momentum follow-through on the NIFTY feed. Two gates per live
// 5-min candle:
//   3rd-candle gate — two consecutive same-direction 5-min candles, each with
//     a body ≥ sumeshMinBody points, arm the next 5-min candle. During that
//     live candle, once NIFTY runs sumeshTriggerPts past the candle's open in
//     the same direction → BUY.
//   2nd-candle gate — the last completed 5-min candle alone has a body ≥
//     sumeshMinBody points. During the live "second" candle, once NIFTY runs
//     sumeshMinBody2 + sumeshTriggerPts past that candle's open in the same
//     direction → BUY immediately, no 3rd-candle wait.
// CE on up-momentum, PE on down-momentum. Fires once per 5-min candle; option
// confirms via premium % off the baseline recorded when the live candle opened.
const SUMESH_TF_MIN = 5;

type SumeshArm = { side: "CE" | "PE"; bucketTime: string; open: number; baseline: Record<string, number>; gate2: boolean; gate3: boolean };
let sumeshArm: SumeshArm | null = null;
// After a BUY, stay disarmed until an opposite-colour 5-min candle completes.
let sumeshCooldown: { side: "CE" | "PE"; bucket: string } | null = null;
let lastSumeshSeenBucket = "";
let lastSumeshFiredBucket = "";

// Check if a "YYYY-MM-DD HH:MM" time string is within market hours (09:15 - 15:30 IST)
function isWithinMarketHoursString(timeStr: string): boolean {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})/.exec(timeStr);
  if (!m) return false;
  const hh = Number(m[2]);
  const mm = Number(m[3]);
  const minutesOfDay = hh * 60 + mm;
  const marketOpen = 9 * 60 + 15; // 09:15
  const marketClose = 15 * 60 + 30; // 15:30
  return minutesOfDay >= marketOpen && minutesOfDay <= marketClose;
}

// Floor a "YYYY-MM-DD HH:MM" candle time to its 5-minute bucket start.
function sumeshBucketStart(timeStr: string): string | null {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})/.exec(timeStr);
  if (!m) return null;
  const floored = String(Math.floor(Number(m[3]) / SUMESH_TF_MIN) * SUMESH_TF_MIN).padStart(2, "0");
  return `${m[1]} ${m[2]}:${floored}`;
}

function resampleNifty5Min(candles: NiftyCandle[]): NiftyCandle[] {
  const out: NiftyCandle[] = [];
  for (const c of candles) {
    // Filter pre-market candles (before 09:15 IST) from liquidity calculations
    if (!isWithinMarketHoursString(c.time)) continue;
    const key = sumeshBucketStart(c.time);
    if (!key) continue;
    const last = out[out.length - 1];
    if (last && last.time === key) {
      last.high = Math.max(last.high, c.high);
      last.low = Math.min(last.low, c.low);
      last.close = c.close;
    } else {
      out.push({ time: key, open: c.open, high: c.high, low: c.low, close: c.close });
    }
  }
  return out;
}

// Latched liquidity hold per scalp — once the trigger lands inside a
// liquidity band it stays held until price clears the level + buffer.
type LiqHold = { side: "CE" | "PE"; level: number; lo: number; hi: number };
let sumeshLiqHold: LiqHold | null = null;
let labheshLiqHold: LiqHold | null = null;

// Armed swing levels from 5-min candles — same math as computeLiquiditySwings
// in strategy-chart.ts, kept local so lightweight-charts stays out of the
// server bundle.
type LiqLevel = { dir: "high" | "low"; level: number; edge: number; crossed: boolean };
function scalpLiquidityLevels(candles: NiftyCandle[], length = 14): LiqLevel[] {
  const n = candles.length;
  const out: LiqLevel[] = [];
  if (n === 0) return out;
  const strict = (p: number, key: "high" | "low") => {
    const v = candles[p][key];
    for (let i = p - length; i <= p + length; i++) {
      if (i === p) continue;
      if (key === "high" ? candles[i][key] >= v : candles[i][key] <= v) return false;
    }
    return true;
  };
  type St = { top: number; btm: number; count: number; crossed: boolean };
  const emit = (st: St | null, dir: "high" | "low") => {
    if (!st) return;
    out.push({ dir, level: dir === "high" ? st.top : st.btm, edge: dir === "high" ? st.btm : st.top, crossed: st.crossed });
  };
  let ph: St | null = null;
  let pl: St | null = null;
  for (let i = 0; i < n; i++) {
    const p = i - length;
    const newPH = p >= length && strict(p, "high");
    const newPL = p >= length && strict(p, "low");
    const lag = p >= 0 ? candles[p] : null;
    if (ph) {
      if (newPH) emit(ph, "high");
      else if (lag && lag.low < ph.top && lag.high > ph.btm) ph.count++;
    }
    if (pl) {
      if (newPL) emit(pl, "low");
      else if (lag && lag.low < pl.top && lag.high > pl.btm) pl.count++;
    }
    if (newPH) {
      const pc = candles[p];
      ph = { top: pc.high, btm: Math.max(pc.open, pc.close), count: 0, crossed: false };
    } else if (ph && !ph.crossed && candles[i].close > ph.top) ph.crossed = true;
    if (newPL) {
      const pc = candles[p];
      pl = { top: Math.min(pc.open, pc.close), btm: pc.low, count: 0, crossed: false };
    } else if (pl && !pl.crossed && candles[i].close < pl.btm) pl.crossed = true;
  }
  emit(ph, "high");
  emit(pl, "low");
  return out;
}

// Returns the updated hold + whether the trigger is blocked this tick.
function liquidityGate(
  side: "CE" | "PE",
  ltp: number,
  bufUp: number,
  bufDown: number,
  candles: NiftyCandle[],
  hold: LiqHold | null
): { hold: LiqHold | null; blocked: boolean; blockedAt: number | null } {
  // Release when cleared past the far edge, or when price backs out of the
  // band on the approach side (no longer standing at the wall).
  if (hold && (hold.side !== side || ltp > hold.hi || ltp < hold.lo)) hold = null;
  if (hold) return { hold, blocked: true, blockedAt: hold.level };
  const dir = side === "CE" ? "high" : "low";
  const bands = scalpLiquidityLevels(candles)
    .filter((x) => x.dir === dir && !x.crossed)
    .map((x) => ({
      level: x.level,
      // Hold zone = the swing's real wick zone (min 1 pt) + buffers.
      lo: (dir === "high" ? Math.min(x.edge, x.level - 1) : x.level) - bufDown,
      hi: (dir === "low" ? Math.max(x.edge, x.level + 1) : x.level) + bufUp,
    }))
    .filter((b) => ltp >= b.lo && ltp <= b.hi)
    .sort((a, b) => Math.abs(ltp - a.level) - Math.abs(ltp - b.level));
  const b = bands[0];
  if (!b) return { hold: null, blocked: false, blockedAt: null };
  return { hold: { side, level: b.level, lo: b.lo, hi: b.hi }, blocked: true, blockedAt: b.level };
}


// ── Liquidity rejection exit — Sumesh/Labhesh in-position trades only.
// Once NIFTY touches the armed swing zone on the trade's side, exit if it
// retreats rejExit pts back past the level's far edge (real rejection).
const liqRejTouch: Record<string, { level: number; peak: number }> = {};
function checkLiqRejectionExits(ltpMap: Record<string, number>) {
  const trades = activeTrades.filter((t) =>
    t.status === "ACTIVE" && t.inPosition &&
    ((t.scalpKind === "sumesh" && sumeshLiqEnabled && sumeshLiqRejExit > 0) ||
     (t.scalpKind === "labhesh" && labheshLiqEnabled && labheshLiqRejExit > 0) ||
     (t.scalpKind === "jumping" && trendJumpLiqEnabled && trendJumpLiqRejExit > 0)));
  for (const s of Object.keys(liqRejTouch)) {
    if (!trades.some((t) => t.symbol === s)) delete liqRejTouch[s];
  }
  if (trades.length === 0) return;
  const nst = getNiftyCandleState();
  const ltp = nst.ltp;
  if (!Number.isFinite(ltp) || ltp <= 0 || nst.completedCandles.length < 30) return;
  const levels = scalpLiquidityLevels(resampleNifty5Min(nst.completedCandles));
  for (const t of trades) {
    const side: "CE" | "PE" = t.symbol.endsWith("CE") ? "CE" : "PE";
    const rej = t.scalpKind === "sumesh" ? sumeshLiqRejExit : t.scalpKind === "jumping" ? trendJumpLiqRejExit : labheshLiqRejExit;
    const dir = side === "CE" ? "high" : "low";
    const st = liqRejTouch[t.symbol];
    if (st && levels.some((x) => x.dir === dir && x.level === st.level && x.crossed)) {
      delete liqRejTouch[t.symbol];
    }
    if (!liqRejTouch[t.symbol]) {
      // Touch = price inside the wick zone, or poking up to rej pts past the line.
      const hit = levels
        .filter((x) => x.dir === dir && !x.crossed)
        .filter((x) => {
          const lo = dir === "high" ? Math.min(x.edge, x.level - 1) : x.level - rej;
          const hi = dir === "low" ? Math.max(x.edge, x.level + 1) : x.level + rej;
          return ltp >= lo && ltp <= hi;
        })
        .sort((a, b) => Math.abs(ltp - a.level) - Math.abs(ltp - b.level))[0];
      if (hit) liqRejTouch[t.symbol] = { level: hit.level, peak: ltp };
    }
    const touch = liqRejTouch[t.symbol];
    if (!touch) continue;
    touch.peak = side === "CE" ? Math.max(touch.peak, ltp) : Math.min(touch.peak, ltp);
    const lv = touch.level;
    // Retreat measured from the level, or from the stall point if it never reached it.
    const breach = side === "CE" ? ltp <= Math.min(lv, touch.peak) - rej : ltp >= Math.max(lv, touch.peak) + rej;
    if (!breach) continue;
    const optLtp = ltpMap[t.symbol];
    if (!Number.isFinite(optLtp) || optLtp <= 0) continue;
    const kind = t.scalpKind === "sumesh" ? "SUMESH" : t.scalpKind === "jumping" ? "JUMPING" : "LABHESH";
    delete liqRejTouch[t.symbol];
    const now = new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
    completeCycleWithoutExit(t.symbol, String(optLtp),
      `${kind} SCALP LIQ REJECT — NIFTY touched liquidity ${dir === "high" ? "swing-high" : "swing-low"} ${lv.toFixed(1)} then fell back ${rej} pts to ${ltp.toFixed(1)} at ${now}`);
  }
}

function checkSumeshScalpWatchdog(ltpMap: Record<string, number>) {
  if (!watchdogEnabled || !scalpingEnabled || !sumeshEnabled) return;

  const watchList = [
    ...waitingTrades.filter((t) => scalpingSymbols[t.symbol] !== false && scalpTimeOk(t)),
    ...activeTrades.filter((t) => t.status === "ACTIVE" && !t.inPosition && scalpingSymbols[t.symbol] !== false && scalpTimeOk(t)),
  ];
  if (watchList.length === 0) return;

  const niftyState = getNiftyCandleState();
  const { currentCandle, completedCandles } = niftyState;
  const niftyLtp = niftyState.ltp;
  if (!currentCandle) return;
  if (!Number.isFinite(niftyLtp) || niftyLtp <= 0) return;
  if (completedCandles.length < SUMESH_TF_MIN * 2) return;

  const currentTime = new Date().toLocaleTimeString("en-GB", { hour12: false });

  // Live 5-min bucket = the bucket the current 1-min candle belongs to.
  const bucketKey = sumeshBucketStart(String(currentCandle.time));
  if (!bucketKey) return;

  const fiveMin = resampleNifty5Min(completedCandles);
  const tailBar = fiveMin[fiveMin.length - 1];
  const completedFiveMin = tailBar && tailBar.time === bucketKey ? fiveMin.slice(0, -1) : fiveMin;
  if (completedFiveMin.length < 1) return;

  // Live bucket open: the partial resampled bar's open if 1-min candles already
  // completed inside this bucket, else the live 1-min candle's open.
  const liveOpen = tailBar && tailBar.time === bucketKey ? tailBar.open : currentCandle.open;
  if (!Number.isFinite(liveOpen)) return;

  const logSym = (sym: string, msg: string) => {
    if (waitingTrades.some((w) => w.symbol === sym)) addLogToWaiting(sym, msg);
    else addLogToActive(sym, msg);
  };

  // Bucket rollover — evaluate the last two completed 5-min candles as setup.
  if (lastSumeshSeenBucket !== bucketKey) {
    lastSumeshSeenBucket = bucketKey;
    sumeshArm = null;
    sumeshLiqHold = null;

    const n = completedFiveMin.length;
    const c1 = n >= 2 ? completedFiveMin[n - 2] : null;
    const c2 = completedFiveMin[n - 1];
    // Pair roles: candle 1 must clear sumeshMinBody, candle 2 clears
    // sumeshMinBody2. In the early gate the last completed candle plays the
    // candle-1 role and the live candle plays candle-2.
    const c2Up = c2.close - c2.open >= sumeshMinBody2;
    const c2Dn = c2.open - c2.close >= sumeshMinBody2;
    const c1Up = !!c1 && c1.close - c1.open >= sumeshMinBody;
    const c1Dn = !!c1 && c1.open - c1.close >= sumeshMinBody;

    // 3rd-candle gate: a completed same-direction pair arms the ±triggerPts gate.
    const gate3 = (c1Up && c2Up) || (c1Dn && c2Dn);
    // 2nd-candle gate: the last completed candle alone qualifies in the
    // candle-1 role — a run of minBody2+triggerPts fires inside the live one.
    const gate2 = c2.close - c2.open >= sumeshMinBody || c2.open - c2.close >= sumeshMinBody;

    // Cooldown: after a BUY, no re-arm until an opposite-colour candle completes.
    if (sumeshCooldown) {
      const startIdx = completedFiveMin.findIndex((b) => b.time >= sumeshCooldown!.bucket);
      const cooled = startIdx >= 0 && completedFiveMin.slice(startIdx).some((b) =>
        sumeshCooldown!.side === "CE" ? b.close < b.open : b.close > b.open);
      if (cooled) sumeshCooldown = null;
    }

    if (!sumeshCooldown && (gate2 || gate3)) {
      const side = c2.close >= c2.open ? "CE" : "PE";
      const dir = side === "CE" ? 1 : -1;
      const baseline: Record<string, number> = {};
      for (const t of watchList) {
        if (!t.symbol.endsWith(side)) continue;
        const p = ltpMap[t.symbol];
        if (Number.isFinite(p) && p > 0) baseline[t.symbol] = p;
      }
      sumeshArm = { side, bucketTime: bucketKey, open: liveOpen, baseline, gate2, gate3 };
      // When both gates armed, the ±triggerPts gate always reaches first, so
      // only log the early gate when the pair didn't arm.
      const armLog = gate3
        ? `SUMESH SCALP armed (${side}) — 2 consecutive 5-min ${side === "CE" ? "green" : "red"} bodies ≥${sumeshMinBody}/${sumeshMinBody2} pts; trigger = ${side === "CE" ? "+" : "−"}${sumeshTriggerPts} pts off candle open ${liveOpen.toFixed(1)} → ${(liveOpen + dir * sumeshTriggerPts).toFixed(1)}`
        : `SUMESH SCALP armed (${side}) — 5-min ${side === "CE" ? "green" : "red"} body ≥${sumeshMinBody} pts; early trigger (2nd-candle gate) = ${side === "CE" ? "+" : "−"}${(sumeshMinBody2 + sumeshTriggerPts).toFixed(1)} pts off candle open ${liveOpen.toFixed(1)} → ${(liveOpen + dir * (sumeshMinBody2 + sumeshTriggerPts)).toFixed(1)}`;
      console.log(`[sumesh-scalp] ${armLog}`);
      for (const t of watchList) {
        if (!t.symbol.endsWith(side)) continue;
        logSym(t.symbol, armLog);
      }
    }
  }

  if (!sumeshArm || sumeshArm.bucketTime !== bucketKey) return;
  if (lastSumeshFiredBucket === bucketKey) return;

  const dir = sumeshArm.side === "CE" ? 1 : -1;
  const move = (niftyLtp - sumeshArm.open) * dir;
  let gate: "g3" | "g2" | null = null;
  let trigLevel = 0;
  if (sumeshArm.gate3 && move >= sumeshTriggerPts) {
    gate = "g3";
    trigLevel = sumeshArm.open + dir * sumeshTriggerPts;
  } else if (sumeshArm.gate2 && move >= sumeshMinBody2 + sumeshTriggerPts) {
    gate = "g2";
    trigLevel = sumeshArm.open + dir * (sumeshMinBody2 + sumeshTriggerPts);
  }
  if (!gate) return;

  // Liquidity respect — a trigger landing within ±buf of an armed swing
  // level on the trade side holds until price clears the level + buffer.
  if (sumeshLiqEnabled) {
    const g = liquidityGate(sumeshArm.side, niftyLtp, sumeshLiqBufUp,
      sumeshLiqBufDown, completedFiveMin, sumeshLiqHold);
    sumeshLiqHold = g.hold;
    if (g.blocked) {
      const clearAt = sumeshArm.side === "CE" ? g.blockedAt! + sumeshLiqBufUp : g.blockedAt! - sumeshLiqBufDown;
      const msg = `SUMESH SCALP held — liquidity ${sumeshArm.side === "CE" ? "swing-high" : "swing-low"} ${g.blockedAt!.toFixed(1)} within −${sumeshLiqBufDown}/+${sumeshLiqBufUp} pts of ${niftyLtp.toFixed(1)}; holds until ${clearAt.toFixed(1)}`;
      console.log(`[sumesh-scalp] ${msg}`);
      for (const t of watchList) {
        if (t.symbol.endsWith(sumeshArm.side)) logSym(t.symbol, msg);
      }
      return;
    }
  }

  for (const t of watchList) {
    if (!t.symbol.endsWith(sumeshArm.side)) continue;
    const hist = symbolPriceHistory[t.symbol] || [];
    const optLtp = ltpMap[t.symbol] ?? (hist.length > 0 ? hist[hist.length - 1] : NaN);
    if (!Number.isFinite(optLtp) || optLtp <= 0) continue;
    if (hist.length >= 2 && optLtp < hist[hist.length - 2]) continue;

    const base = sumeshArm.baseline[t.symbol];
    const need = Number.isFinite(base) ? base * (1 + scalpingPremiumConfirmPct / 100) : Infinity;
    if (optLtp < need) {
      const reason = !Number.isFinite(base)
        ? "no premium baseline at candle open"
        : `premium +${(((optLtp / base) - 1) * 100).toFixed(1)}% vs need +${scalpingPremiumConfirmPct}%`;
      console.log(`[sumesh-scalp] ${t.symbol} skipped — option not confirming (${reason})`);
      logSym(t.symbol, `SUMESH SCALP skipped — option not confirming (${reason})`);
      continue;
    }

    const sign = sumeshArm.side === "CE" ? "+" : "−";
    const why = gate === "g3"
      ? `5-min momentum: 2 consecutive ${sumeshArm.side === "CE" ? "green" : "red"} bodies ≥${sumeshMinBody}/${sumeshMinBody2} pts; live candle hit ${trigLevel.toFixed(1)} (${sumeshArm.open.toFixed(1)} ${sign}${sumeshTriggerPts})`
      : `5-min momentum: 2nd candle itself ran ${sign}${(sumeshMinBody2 + sumeshTriggerPts).toFixed(1)} pts off open ${sumeshArm.open.toFixed(1)} → hit ${trigLevel.toFixed(1)}, no 3rd-candle wait`;
    const logMsg = `WATCHDOG SUMESH SCALPING BUY (${sumeshArm.side} — ${why} at ${niftyLtp.toFixed(1)}; premium +${(((optLtp / base) - 1) * 100).toFixed(1)}% off ₹${base.toFixed(1)}) at ₹${optLtp.toFixed(2)} at ${currentTime}`;
    console.log(`[sumesh-scalp] Triggering BUY for ${t.symbol} — ${logMsg}`);
    if (waitingTrades.some((w) => w.symbol === t.symbol)) {
      activateWaitingTrade(t.symbol, String(optLtp), logMsg);
    } else {
      updateActiveTradeBuy(t.symbol, String(optLtp), logMsg, true);
    }
    lastSumeshFiredBucket = bucketKey;
    sumeshCooldown = { side: sumeshArm.side, bucket: bucketKey };
    sumeshArm = null;
    sumeshLiqHold = null;
    break;
  }
}

// ─── Suresh Scalp Engine ───
// Pivot-break momentum on 5-min NIFTY candles: a completed 5-min candle whose
// body (≥ sureshMinBody pts) crosses a daily pivot level (P/R1/R2/R3/S1/S2/S3).
//   Strong cross — ≥75% of the body lies beyond the level → arms the next
//     5-min candle immediately.
//   Weak cross — <75% beyond → the next candle decides:
//     · same direction, body fully beyond the level → arms the candle after.
//     · opposite direction but body fully beyond → waits once more; a same-
//       direction candle then arms the following candle.
//     · body not beyond the level, or a doji, or the re-confirmation candle
//       fails → setup cancelled.
// During an armed live candle, once NIFTY runs sureshTriggerPts past the
// candle's open in the same direction, holds it for sureshHoldSec seconds, and
// the break started within the first sureshMaxSec seconds → BUY (CE on upward
// cross, PE on downward cross). Once per 5-min candle; option confirms via
// premium % off the candle-open baseline.
type SureshArm = {
  side: "CE" | "PE";
  bucketTime: string;
  open: number;
  trigLevel: number;
  levelName: string;
  levelPrice: number;
  setupBody: number;
  baseline: Record<string, number>;
};
type SureshPending = { side: "CE" | "PE"; levelName: string; levelPrice: number; setupBody: number; stage: 1 | 2 };
let sureshArm: SureshArm | null = null;
let sureshPending: SureshPending | null = null;
let sureshHoldStart: number | null = null;
let lastSureshSeenBucket = "";
let lastSureshFiredBucket = "";

function checkSureshScalpWatchdog(ltpMap: Record<string, number>) {
  if (!watchdogEnabled || !scalpingEnabled || !sureshEnabled) return;

  const watchList = [
    ...waitingTrades.filter((t) => scalpingSymbols[t.symbol] !== false && scalpTimeOk(t)),
    ...activeTrades.filter((t) => t.status === "ACTIVE" && !t.inPosition && scalpingSymbols[t.symbol] !== false && scalpTimeOk(t)),
  ];
  if (watchList.length === 0) return;

  const niftyState = getNiftyCandleState();
  const { currentCandle, completedCandles } = niftyState;
  const niftyLtp = niftyState.ltp;
  if (!currentCandle) return;
  if (!Number.isFinite(niftyLtp) || niftyLtp <= 0) return;
  if (completedCandles.length < SUMESH_TF_MIN) return;

  const currentTime = new Date().toLocaleTimeString("en-GB", { hour12: false });
  const now = new Date();
  // Seconds elapsed inside the current 5-min bucket (buckets anchor at :00/:05…
  // same as sumeshBucketStart flooring).
  const elapsedSec = (now.getMinutes() % SUMESH_TF_MIN) * 60 + now.getSeconds();

  const bucketKey = sumeshBucketStart(String(currentCandle.time));
  if (!bucketKey) return;

  const fiveMin = resampleNifty5Min(completedCandles);
  const tailBar = fiveMin[fiveMin.length - 1];
  const completedFiveMin = tailBar && tailBar.time === bucketKey ? fiveMin.slice(0, -1) : fiveMin;
  if (completedFiveMin.length < 1) return;

  const liveOpen = tailBar && tailBar.time === bucketKey ? tailBar.open : currentCandle.open;
  if (!Number.isFinite(liveOpen)) return;

  const logSym = (sym: string, msg: string) => {
    if (waitingTrades.some((w) => w.symbol === sym)) addLogToWaiting(sym, msg);
    else addLogToActive(sym, msg);
  };

  // Bucket rollover — check if the just-completed 5-min candle crossed a pivot.
  if (lastSureshSeenBucket !== bucketKey) {
    lastSureshSeenBucket = bucketKey;
    sureshArm = null;
    sureshHoldStart = null;

    const c1 = completedFiveMin[completedFiveMin.length - 1];
    const prev = niftyPrevDayOhlc(completedCandles, bucketKey.slice(0, 10));
    const levels = prev ? niftyPivotLevels(prev) : [];
    const body = c1.close - c1.open;
    let side: "CE" | "PE" | null = null;
    let crossed: { name: string; price: number } | undefined;
    if (body >= sureshMinBody) {
      crossed = levels.find((l) => c1.open < l.price && c1.close > l.price);
      if (crossed) side = "CE";
    } else if (-body >= sureshMinBody) {
      crossed = levels.find((l) => c1.open > l.price && c1.close < l.price);
      if (crossed) side = "PE";
    }

    const armFor = (s: "CE" | "PE", levelName: string, levelPrice: number, setupBody: number, confirmClose: number | null) => {
      const trigLevel = s === "CE" ? liveOpen + sureshTriggerPts : liveOpen - sureshTriggerPts;
      const baseline: Record<string, number> = {};
      for (const t of watchList) {
        if (!t.symbol.endsWith(s)) continue;
        const p = ltpMap[t.symbol];
        if (Number.isFinite(p) && p > 0) baseline[t.symbol] = p;
      }
      sureshArm = { side: s, bucketTime: bucketKey, open: liveOpen, trigLevel, levelName, levelPrice, setupBody, baseline };
      const armLog = confirmClose != null
        ? `SURESH SCALP armed (${s}) — weak ${levelName} ${levelPrice.toFixed(1)} cross (body ${setupBody.toFixed(1)} pts, majority ${s === "CE" ? "below" : "above"}) confirmed by next candle close ${confirmClose.toFixed(1)}; trigger = ${s === "CE" ? "+" : "−"}${sureshTriggerPts} off open ${liveOpen.toFixed(1)} → ${trigLevel.toFixed(1)}, held ${sureshHoldSec}s within first ${sureshMaxSec}s`
        : `SURESH SCALP armed (${s}) — 5-min candle body ${setupBody.toFixed(1)} pts crossed ${levelName} ${levelPrice.toFixed(1)}; trigger = ${s === "CE" ? "+" : "−"}${sureshTriggerPts} off open ${liveOpen.toFixed(1)} → ${trigLevel.toFixed(1)}, held ${sureshHoldSec}s within first ${sureshMaxSec}s`;
      console.log(`[suresh-scalp] ${armLog}`);
      for (const t of watchList) {
        if (!t.symbol.endsWith(s)) continue;
        logSym(t.symbol, armLog);
      }
    };

    if (side && crossed) {
      // Strong cross: ≥75% of the body beyond the level → arm next candle.
      // Weak cross: defer to the confirmation candle(s).
      const bodyLen = Math.abs(body);
      const beyond = side === "CE" ? c1.close - crossed.price : crossed.price - c1.close;
      const strong = beyond / bodyLen >= 0.75;
      if (strong) {
        sureshPending = null;
        armFor(side, crossed.name, crossed.price, bodyLen, null);
      } else {
        sureshPending = { side, levelName: crossed.name, levelPrice: crossed.price, setupBody: bodyLen, stage: 1 };
        const waitLog = `SURESH SCALP watching (${side}) — body ${bodyLen.toFixed(1)} pts crossed ${crossed.name} ${crossed.price.toFixed(1)} but <75% of body beyond; needs next candle ${side === "CE" ? "green" : "red"} with body fully ${side === "CE" ? "above" : "below"} ${crossed.price.toFixed(1)}`;
        console.log(`[suresh-scalp] ${waitLog}`);
        for (const t of watchList) {
          if (t.symbol.endsWith(side)) logSym(t.symbol, waitLog);
        }
      }
    } else if (sureshPending) {
      const p = sureshPending;
      const cBody = c1.close - c1.open;
      const cDir: "CE" | "PE" | null = cBody > 0 ? "CE" : cBody < 0 ? "PE" : null;
      const doji = Math.abs(cBody) < sureshMinBody;
      const bodyBeyond = p.side === "CE" ? Math.min(c1.open, c1.close) > p.levelPrice : Math.max(c1.open, c1.close) < p.levelPrice;
      const cancel = (why: string) => {
        sureshPending = null;
        const failLog = `SURESH SCALP cancelled (${p.side}) — ${why}`;
        console.log(`[suresh-scalp] ${failLog}`);
        for (const t of watchList) {
          if (t.symbol.endsWith(p.side)) logSym(t.symbol, failLog);
        }
      };
      if (!bodyBeyond) {
        cancel(`candle body not fully ${p.side === "CE" ? "above" : "below"} ${p.levelName} ${p.levelPrice.toFixed(1)}`);
      } else if (p.stage === 1 && cDir !== p.side && !doji) {
        // Opposite-color candle holding beyond the level → one more chance:
        // the next candle must complete in the trade direction.
        p.stage = 2;
        const waitLog = `SURESH SCALP watching (${p.side}) — ${p.side === "CE" ? "red" : "green"} candle held ${p.side === "CE" ? "above" : "below"} ${p.levelName} ${p.levelPrice.toFixed(1)}; waiting for a ${p.side === "CE" ? "green" : "red"} candle to arm`;
        console.log(`[suresh-scalp] ${waitLog}`);
        for (const t of watchList) {
          if (t.symbol.endsWith(p.side)) logSym(t.symbol, waitLog);
        }
      } else if (cDir === p.side && !doji) {
        sureshPending = null;
        armFor(p.side, p.levelName, p.levelPrice, p.setupBody, c1.close);
      } else {
        cancel(`confirmation candle ${doji ? "doji-like (body <" + sureshMinBody + " pts)" : `closed ${p.side === "CE" ? "red" : "green"}`}`);
      }
    }
  }

  if (!sureshArm || sureshArm.bucketTime !== bucketKey) return;
  if (lastSureshFiredBucket === bucketKey) return;

  const broken = sureshArm.side === "CE" ? niftyLtp >= sureshArm.trigLevel : niftyLtp <= sureshArm.trigLevel;
  if (!broken) {
    sureshHoldStart = null;
    return;
  }
  // Break must begin inside the first sureshMaxSec seconds of the candle;
  // once begun it may finish its hold past that window.
  if (sureshHoldStart == null && elapsedSec <= sureshMaxSec) sureshHoldStart = elapsedSec;
  if (sureshHoldStart == null || elapsedSec - sureshHoldStart < sureshHoldSec) return;

  for (const t of watchList) {
    if (!t.symbol.endsWith(sureshArm.side)) continue;
    const hist = symbolPriceHistory[t.symbol] || [];
    const optLtp = ltpMap[t.symbol] ?? (hist.length > 0 ? hist[hist.length - 1] : NaN);
    if (!Number.isFinite(optLtp) || optLtp <= 0) continue;
    if (hist.length >= 2 && optLtp < hist[hist.length - 2]) continue;

    const base = sureshArm.baseline[t.symbol];
    const need = Number.isFinite(base) ? base * (1 + scalpingPremiumConfirmPct / 100) : Infinity;
    if (optLtp < need) {
      const reason = !Number.isFinite(base)
        ? "no premium baseline at candle open"
        : `premium +${(((optLtp / base) - 1) * 100).toFixed(1)}% vs need +${scalpingPremiumConfirmPct}%`;
      console.log(`[suresh-scalp] ${t.symbol} skipped — option not confirming (${reason})`);
      logSym(t.symbol, `SURESH SCALP skipped — option not confirming (${reason})`);
      continue;
    }

    const logMsg = `WATCHDOG SURESH SCALPING BUY (${sureshArm.side} — 5-min candle body ${sureshArm.setupBody.toFixed(1)} pts crossed ${sureshArm.levelName} ${sureshArm.levelPrice.toFixed(1)}; live candle hit ${sureshArm.trigLevel.toFixed(1)} (${sureshArm.open.toFixed(1)} ${sureshArm.side === "CE" ? "+" : "−"}${sureshTriggerPts}) held ${elapsedSec - (sureshHoldStart ?? elapsedSec)}s at ${niftyLtp.toFixed(1)}; premium +${(((optLtp / base) - 1) * 100).toFixed(1)}% off ₹${base.toFixed(1)}) at ₹${optLtp.toFixed(2)} at ${currentTime}`;
    console.log(`[suresh-scalp] Triggering BUY for ${t.symbol} — ${logMsg}`);
    if (waitingTrades.some((w) => w.symbol === t.symbol)) {
      activateWaitingTrade(t.symbol, String(optLtp), logMsg);
    } else {
      updateActiveTradeBuy(t.symbol, String(optLtp), logMsg, true);
    }
    lastSureshFiredBucket = bucketKey;
    sureshArm = null;
    break;
  }
}

let tickInProgress = false;

async function tick() {

  if (!engineRunning) {
    console.log("[trade-engine] Tick called but engine not running, skipping");
    return;
  }

  if (tickInProgress) return;
  tickInProgress = true;
  
  try {

    // 1. Fetch strategy signals from port 4000 for each relevant symbol
    //    - waiting trades (need BUY to activate)
    //    - active trades not in position (need BUY to re-enter after SELL/SL/Target)

    const symbolsToQuery = new Set<string>();

    // Bound symbols query their FAKE_CE / FAKE_PE stream instead of their own name
    const signalSourceFor = (sym: string) => niftySignalBinding[sym] ?? sym;

    for (const t of waitingTrades) symbolsToQuery.add(signalSourceFor(t.symbol));
    for (const t of activeTrades) {
      if (t.status === "ACTIVE" && !t.inPosition) symbolsToQuery.add(signalSourceFor(t.symbol));
      if (t.status === "ACTIVE" && t.inPosition) symbolsToQuery.add(signalSourceFor(t.symbol));
    }

    // Real LTP for bound symbols — stamped into relayed fake signals as `close`
    const boundSymbols = new Set<string>();
    for (const t of waitingTrades) if (niftySignalBinding[t.symbol]) boundSymbols.add(t.symbol);
    for (const t of activeTrades) if (t.status === "ACTIVE" && niftySignalBinding[t.symbol]) boundSymbols.add(t.symbol);

    const boundLtp: Record<string, number> = {};
    if (boundSymbols.size > 0) {
      try {
        const ltpRes = await fetch(`${API_URL}/prices?symbols=${[...boundSymbols].join(",")}`);
        const prices = await ltpRes.json();
        if (Array.isArray(prices)) {
          for (const p of prices) {
            if (p?.symbol && Number.isFinite(Number(p.ltp))) {
              const val = Number(p.ltp);
              boundLtp[p.symbol] = val;
              latestKnownLtp[p.symbol] = val;
            }
          }
        }
      } catch { /* market data not running */ }
    }

    // Real option candle closes for bound symbols — the option's own candles
    // are built by angel-feed and sent to the strategy server, so /evaluate
    // carries its true completed-candle close (not an LTP approximation).
    // Falls back to the LTP-freeze emulation below when unavailable.
    const boundRealClose: Record<string, { close: number; time: string }> = {};
    if (boundSymbols.size > 0) {
      await Promise.all(
        [...boundSymbols].map(async (real) => {
          try {
            const r = await fetch(`${STRATEGY_URL}/evaluate?symbol=${encodeURIComponent(real)}`);
            const d = await r.json();
            const c = Number(d?.close);
            const t = d?.lastCandleTime || d?.candles?.[d.candles.length - 1]?.time;
            if (Number.isFinite(c) && t) boundRealClose[real] = { close: c, time: String(t) };
          } catch { /* option stream not ready yet — fallback to LTP freeze below */ }
        })
      );
    }

    // Track the active strategy name — logged on first sight and on switch.
    try {
      const stratRes = await fetch(`${STRATEGY_URL}/strategy`);
      const stratData = await stratRes.json();
      const name = String(stratData?.activeStrategy || "");
      if (name) {
        if (name !== lastLoggedStrategyName) {
          addLogToAllSymbols(lastLoggedStrategyName ? `Strategy switched → ${name}` : `Strategy: ${name}`);
          lastLoggedStrategyName = name;
        }
      }
    } catch { /* strategy server not running */ }

    for (const sym of symbolsToQuery) {
      try {
        const res = await fetch(`${STRATEGY_URL}/evaluate?symbol=${encodeURIComponent(sym)}`);
        const signal = await res.json();

        // Rolling closes per signal source — feeds the auto re-entry
        // "highest close of previous 10 candles" breakout wall.
        if (signal && Array.isArray(signal.candles) && signal.candles.length > 0) {
          recentCloses[sym] = signal.candles
            .slice(-11)
            .map((c: { close?: unknown }) => Number(c?.close))
            .filter(Number.isFinite);
        }

        if (signal && signal.signal) {
          if (signal.symbol === "FAKE_CE" || signal.symbol === "FAKE_PE") {
            // Relay the fake-stream signal to every bound symbol, with close stamped
            // to the option's real LTP so entries/exits book at the real premium.
            const src = signal.symbol;
            for (const real of Object.keys(niftySignalBinding)) {
              if (niftySignalBinding[real] !== src) continue;
              const stamped = { ...signal, symbol: real };

              // Resolve the option's real price with fallbacks:
              // 1. Live LTP from this poll
              // 2. Completed candle close from option's own /evaluate
              // 3. Persistent cached LTP from monitor loop
              // 4. Previously frozen candle close
              // 5. Last tick LTP
              const rawOptionPrice = Number.isFinite(boundLtp[real]) && boundLtp[real] > 0
                ? boundLtp[real]
                : (Number.isFinite(boundRealClose[real]?.close) && boundRealClose[real].close > 0)
                  ? boundRealClose[real].close
                  : (Number.isFinite(latestKnownLtp[real]) && latestKnownLtp[real] > 0)
                    ? latestKnownLtp[real]
                    : (Number.isFinite(lastCandleCloseMap[real]) && lastCandleCloseMap[real] > 0)
                      ? lastCandleCloseMap[real]
                      : boundLastTickLtp[real];

              // Sanity check: options on Nifty/Sensex trade in premiums (typically < 3000-5000), NEVER at index values (~25k-85k)
              const isValidOptionPrice = Number.isFinite(rawOptionPrice) && rawOptionPrice > 0 && rawOptionPrice < 10000;

              if (isValidOptionPrice) {
                stamped.close = rawOptionPrice;
              } else {
                delete stamped.close; // NEVER leave the index close!
              }

              const srcCt = signal.lastCandleTime || signal.candles?.[signal.candles.length - 1]?.time;
              if (srcCt) {
                const realClose = boundRealClose[real];
                if (realClose && Number.isFinite(realClose.close) && realClose.close < 10000) {
                  if (boundLastOptionCandleTime[real] !== realClose.time) {
                    lastCandleCloseMap[real] = realClose.close;
                    boundLastOptionCandleTime[real] = realClose.time;
                  }
                } else if (isValidOptionPrice) {
                  if (boundLastSeenCandle[real] === undefined) {
                    lastCandleCloseMap[real] = rawOptionPrice;
                  } else if (boundLastSeenCandle[real] !== srcCt && Number.isFinite(boundLastTickLtp[real])) {
                    lastCandleCloseMap[real] = boundLastTickLtp[real];
                  }
                }
                boundLastSeenCandle[real] = srcCt;
                if (isValidOptionPrice) boundLastTickLtp[real] = rawOptionPrice;
              }

              // Guard against relaying BUY/REENTER with index price if option price is completely missing
              if ((signal.signal === "BUY" || signal.signal === "REENTER" || signal.signal === "BOOMBUY") && !isValidOptionPrice) {
                console.warn(`[trade-engine] ${signal.signal} signal for bound option ${real} suppressed: real option price unavailable (would leak index price ₹${signal.close})`);
                continue;
              }

              handleStrategySignal(stamped);
            }
          } else {
            handleStrategySignal(signal);
          }
        }
      } catch { /* strategy engine not running */ }
    }



    // 2. Fetch LTP prices from port 2000 for active trades in position (+ re-entry monitoring)

    const inPositionTrades = activeTrades.filter((t) => t.status === "ACTIVE" && (t.inPosition || (t.reEntryAfterTargetEnabled && t.reEntryExitPrice)));

    if (inPositionTrades.length > 0) {

      const symbols = inPositionTrades.map((t) => t.symbol);

      try {

        const list = symbols.join(",");

        const [priceRes, timeRes] = await Promise.all([
          fetch(`${API_URL}/prices?symbols=${list}`),
          fetch(`${API_URL}/market-time`).catch(() => null),
        ]);

        const prices = await priceRes.json();

        let marketTime = "";
        if (timeRes && timeRes.ok) {
          const timeData = await timeRes.json();
          if (timeData?.marketTime) {
            const timePart = String(timeData.marketTime).match(/(\d{1,2}:\d{2}:\d{2})/);
            if (timePart) marketTime = timePart[1];
          }
        }

        const ltpMap: Record<string, number> = {};

        if (Array.isArray(prices)) {

          for (const p of prices) {

            if (p?.symbol) {

              const v = Number(p.ltp);

              if (Number.isFinite(v)) {
                ltpMap[p.symbol] = v;
                latestKnownLtp[p.symbol] = v;
              }

            }

          }

        }

        handleLtpMonitoring(ltpMap, marketTime);

      } catch { /* market data not running */ }
    }

    // 3b. Scalping Watchdog Check
    const scalpEligibleSymbols = [
      ...waitingTrades.map((t) => t.symbol),
      ...activeTrades.filter((t) => t.status === "ACTIVE" && !t.inPosition).map((t) => t.symbol),
    ];
    if (watchdogEnabled && scalpingEnabled && (liveReversalEnabled || trendScalpEnabled || trendJumpEnabled || sumeshEnabled || sureshEnabled) && scalpEligibleSymbols.length > 0) {
      const waitingSymbols = scalpEligibleSymbols.join(",");
      const scalpLtpMap: Record<string, number> = {};
      try {
        const res = await fetch(`${API_URL}/prices?symbols=${waitingSymbols}`);
        const prices = await res.json();
        if (Array.isArray(prices)) {
          for (const p of prices) {
            if (p?.symbol && Number.isFinite(Number(p.ltp))) {
              const val = Number(p.ltp);
              scalpLtpMap[p.symbol] = val;
              latestKnownLtp[p.symbol] = val;

              // Append to rolling history (keep last 5 ticks)
              const hist = symbolPriceHistory[p.symbol] || [];
              hist.push(val);
              if (hist.length > 5) hist.shift();
              symbolPriceHistory[p.symbol] = hist;
            }
          }
        }
      } catch { /* market data not running */ }

      reportScalpDogStatus(scalpLtpMap);
      checkScalpingWatchdog(scalpLtpMap);
      checkTrendScalpWatchdog(scalpLtpMap);
      checkTrendJumpWatchdog(scalpLtpMap);
      checkSumeshScalpWatchdog(scalpLtpMap);
      checkSureshScalpWatchdog(scalpLtpMap);
      checkLabheshScalpWatchdog(scalpLtpMap);
      checkLiqRejectionExits(scalpLtpMap);
      checkBurstScalpWatchdog(scalpLtpMap);
    }

    // 4. Auto Trigger check — auto-activate waiting trades based on time and/or price
    // Uses server system time (IST) and live LTP from API
    // Batch-fetches all LTPs upfront to avoid per-trade sequential fetches causing tick overlap
    const sysNowTrigger = new Date();
    const sysH = sysNowTrigger.getHours();
    const sysM = sysNowTrigger.getMinutes();
    const sysS = sysNowTrigger.getSeconds();
    const sysTotalSecs = sysH * 3600 + sysM * 60 + sysS;
    const sysTimeStr = `${String(sysH).padStart(2, "0")}:${String(sysM).padStart(2, "0")}:${String(sysS).padStart(2, "0")}`;

    // Collect trigger-eligible trades (snapshot to avoid mutation issues)
    const triggerCandidates = [...waitingTrades].filter(trade => {
      if (!trade.triggerTimerEnabled) return false;
      if (triggerTimerFired.has(trade.symbol)) return false;
      const timeEnabled = trade.triggerTimeEnabled !== false;
      const priceEnabled = trade.triggerPriceEnabled !== false;
      if (!timeEnabled && !priceEnabled) return false;
      return true;
    });

    // Batch-fetch LTP for all trigger candidates in a single API call
    const triggerLtpMap: Record<string, number> = {};
    if (triggerCandidates.length > 0) {
      try {
        const triggerSymbols = triggerCandidates.map(t => t.symbol).join(",");
        const res = await fetch(`${API_URL}/prices?symbols=${triggerSymbols}`);
        const prices = await res.json();
        if (Array.isArray(prices)) {
          for (const p of prices) {
            if (p?.symbol && p?.ltp != null) triggerLtpMap[p.symbol] = Number(p.ltp);
          }
        }
      } catch {
        console.log(`[auto-trigger] Batch LTP fetch failed, skipping trigger check this tick`);
      }
    }

    for (const trade of triggerCandidates) {
      if (triggerTimerFired.has(trade.symbol)) continue; // Re-check after batch processing

      const timeEnabled = trade.triggerTimeEnabled !== false;
      const priceEnabled = trade.triggerPriceEnabled !== false;

      // 1. Time Check
      let timeMatched = true;
      if (timeEnabled) {
        const targetH = trade.triggerHours ?? 0;
        const targetM = trade.triggerMinutes ?? 0;
        const targetS = trade.triggerSeconds ?? 0;
        const targetTotalSecs = targetH * 3600 + targetM * 60 + targetS;
        
        // Match if current time is within [target, target + 60] seconds
        timeMatched = (sysTotalSecs >= targetTotalSecs && sysTotalSecs <= targetTotalSecs + 60);
      }

      if (!timeMatched) continue;

      // 2. Price Check — use pre-fetched LTP
      let priceMatched = true;
      const currentLtp = triggerLtpMap[trade.symbol] ?? NaN;

      if (priceEnabled) {
        const minP = trade.triggerMinPrice ?? 0;
        const maxP = trade.triggerMaxPrice ?? Infinity;

        if (!Number.isFinite(currentLtp)) {
          console.log(`[auto-trigger] ${trade.symbol}: no valid LTP, skipping`);
          continue;
        }

        priceMatched = (currentLtp >= minP && currentLtp <= maxP);
      }

      // If price is enabled but not matched, we just skip this tick (wait for price to enter range)
      // EXCEPT if Time is also enabled and matched - if time matched but price didn't, we mark as fired (missed window)
      if (priceEnabled && !priceMatched) {
        if (timeEnabled) {
          // Time matched but price didn't - window will eventually pass
          // If we're at the very end of the 60s window, we can mark as fired to stop trying
          if (sysTotalSecs > (trade.triggerHours ?? 0) * 3600 + (trade.triggerMinutes ?? 0) * 60 + (trade.triggerSeconds ?? 0) + 55) {
             console.log(`[auto-trigger] ${trade.symbol}: Time window closing, price never hit range. Marking as fired.`);
             addLogToWaiting(trade.symbol, `Auto Trigger: Time window passed, price ${currentLtp} never entered range.`);
             triggerTimerFired.add(trade.symbol);
          }
        }
        continue;
      }

      // Both conditions (that are enabled) are met!
      const ltpStr = Number.isFinite(currentLtp) ? String(currentLtp) : "0";
      const reasonParts = [];
      if (timeEnabled) reasonParts.push(`Time ${sysTimeStr}`);
      if (priceEnabled) reasonParts.push(`Price ₹${currentLtp}`);
      const reason = reasonParts.join(" & ");

      console.log(`[auto-trigger] ${trade.symbol}: ${reason} met, activating!`);
      addLogToWaiting(trade.symbol, `Auto Trigger fired (${reason})`);
      activateWaitingTrade(trade.symbol, ltpStr, `Auto Trigger BUY at ₹${ltpStr} (${reason})`);
      triggerTimerFired.add(trade.symbol);
    }

    // 5. Card Auto Trigger Buy check — on-the-fly trigger price set via Active Trades UI card
    const autoTriggerCandidates = [
      ...waitingTrades.filter((t) => t.autoTriggerBuyPrice != null && Number.isFinite(t.autoTriggerBuyPrice)),
      ...activeTrades.filter((t) => t.status === "ACTIVE" && !t.inPosition && t.autoTriggerBuyPrice != null && Number.isFinite(t.autoTriggerBuyPrice)),
    ];
    if (autoTriggerCandidates.length > 0) {
      const atSymbols = [...new Set(autoTriggerCandidates.map((t) => t.symbol))].join(",");
      try {
        const atRes = await fetch(`${API_URL}/prices?symbols=${atSymbols}`);
        const atPrices = await atRes.json();
        if (Array.isArray(atPrices)) {
          for (const p of atPrices) {
            if (!p?.symbol || p?.ltp == null) continue;
            const currentLtp = Number(p.ltp);
            if (!Number.isFinite(currentLtp)) continue;

            // Check waiting trades
            const waiting = waitingTrades.find((t) => t.symbol === p.symbol && t.autoTriggerBuyPrice != null);
            const waitingMode = waiting?.autoTriggerBuyMode ?? "below";
            if (waiting && waiting.autoTriggerBuyPrice != null && (waitingMode === "below" ? currentLtp <= waiting.autoTriggerBuyPrice : currentLtp >= waiting.autoTriggerBuyPrice)) {
              const targetPrice = waiting.autoTriggerBuyPrice;
              delete waiting.autoTriggerBuyPrice;
              delete waiting.autoTriggerBuyMode;
              const ltpStr = String(currentLtp);
              const now = new Date();
              const timeStr = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
              const logLine = `AUTO TRIGGER BUY triggered for ₹${ltpStr} (${waitingMode === "below" ? "dropped to" : "exceeded"} ₹${targetPrice}) at ${timeStr}`;
              console.log(`[trade-engine] ${waiting.symbol}: ${logLine}`);
              activateWaitingTrade(waiting.symbol, ltpStr, logLine);
              delete pendingBuyBuffer[waiting.symbol];
              setPendingSkippedBuy(waiting.symbol, false);
              continue;
            }

            // Check active trades (between cycles / not in position)
            const active = activeTrades.find((t) => t.symbol === p.symbol && t.status === "ACTIVE" && !t.inPosition && t.autoTriggerBuyPrice != null);
            const activeMode = active?.autoTriggerBuyMode ?? "below";
            if (active && active.autoTriggerBuyPrice != null && (activeMode === "below" ? currentLtp <= active.autoTriggerBuyPrice : currentLtp >= active.autoTriggerBuyPrice)) {
              const targetPrice = active.autoTriggerBuyPrice;
              delete active.autoTriggerBuyPrice;
              delete active.autoTriggerBuyMode;
              const ltpStr = String(currentLtp);
              const now = new Date();
              const timeStr = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
              const logLine = `AUTO TRIGGER BUY triggered for ₹${ltpStr} (${activeMode === "below" ? "dropped to" : "exceeded"} ₹${targetPrice}) at ${timeStr}`;
              console.log(`[trade-engine] ${active.symbol}: ${logLine}`);
              updateActiveTradeBuy(active.symbol, ltpStr, logLine);
              delete pendingBuyBuffer[active.symbol];
              setPendingSkippedBuy(active.symbol, false);
            }
          }
        }
      } catch { /* API unreachable this tick */ }
    }

  } catch (e) {

    console.error("[trade-engine] tick error:", e);

  } finally {
    tickInProgress = false;
  }

  persistState();

}



// ─── Public API ───



export function getEngineState() {

  return {

    waitingTrades: waitingTrades.map((t) => ({
      ...t,
      scalpDog: scalpingSymbols[t.symbol] !== false,
    })),

    activeTrades: activeTrades.map((t) => ({
      ...t,
      scalpDog: scalpingSymbols[t.symbol] !== false,
    })),

    tradeHistory,

    lastStrategyCandleTime,

    engineRunning,

    scalpingWatchdogArmed: watchdogEnabled && scalpingEnabled && (liveReversalEnabled || trendScalpEnabled || trendJumpEnabled || sumeshEnabled || sureshEnabled),

    symbolsWithFirstSignal: [...symbolsWithFirstSignal],

    symbolHistoryStatus,

    niftySignalBinding: { ...niftySignalBinding },

    historyFetchLogs: [...historyFetchLogs],

    aiSuggestions: [...aiSuggestions],

    aiGuardActive: isAiGuardActive(),

    aiSymbolEnabled: { ...aiSymbolEnabled },

    aiRegime: Object.fromEntries(
      Object.entries(lastAiResult).map(([k, v]) => [k, { regime: v.marketRegime, confidence: v.confidence }])
    ),

    pendingBuyBuffer: Object.fromEntries(
      Object.entries(pendingBuyBuffer).map(([k, v]) => [k, {
        signalType: v.signalType,
        candlesElapsed: v.candlesElapsed,
        maxCandles: getAiGuardSettings().entryBufferMaxCandles,
      }])
    ),

  };

}



// Force a symbol into the initialized set — user accepts running without full history
// Stamps status "ready" so the history poll loops stop and can't overwrite it
// with "failed" afterwards; persisted so a restart keeps the init.
export function forceInitSymbol(symbol: string) {
  symbolHistoryStatus[symbol] = { status: "ready", candleCount: symbolHistoryStatus[symbol]?.candleCount || 0 };
  symbolsWithFirstSignal.add(symbol);
  pushHistoryLog(`${symbol} force-initialized — marked ready without history`);
  addLogToWaiting(symbol, `Force Init — marked ready (history check bypassed)`);
  persistState();
}

// "Use Nifty" — bind a symbol's strategy signals to the FAKE_CE / FAKE_PE
// index streams instead of its own candles. PE symbols get FAKE_PE (mirrored).
export function bindNiftySignal(symbol: string) {
  const src = symbol.endsWith("PE") ? "FAKE_PE" : "FAKE_CE";
  niftySignalBinding[symbol] = src;
  symbolHistoryStatus[symbol] = { status: "ready", candleCount: 0 };
  symbolsWithFirstSignal.add(symbol);
  pushHistoryLog(`${symbol} bound to ${src} — using Nifty50 index candles for strategy signals`);
  addLogToWaiting(symbol, `Use Nifty — strategy signals now sourced from ${src} (Nifty50 index)`);
  persistState();
}

// Revert a bound symbol to its own strategy stream. If the real history was
// never loaded the strategy has no candles for it — chart goes blank and
// signals stay WAIT; harmless (price-based SL/target still run on real LTP).
export function unbindNiftySignal(symbol: string) {
  if (!niftySignalBinding[symbol]) return;
  delete niftySignalBinding[symbol];
  delete recentCloses[symbol];
  delete boundLastOptionCandleTime[symbol];
  delete boundLastSeenCandle[symbol];
  delete boundLastTickLtp[symbol];
  delete lastLoggedSlLevel[symbol];
  delete lastLoggedSlLevel[`${symbol}-std`];
  pushHistoryLog(`${symbol} unbound — strategy signals reverted to its own candles`);
  addLogToWaiting(symbol, `Signal source switched back to ${symbol}'s own candles`);
  persistState();
}

// Retry history fetch for a symbol that was force-initialized without history
export function retryHistoryFetch(symbol: string) {
  if (!waitingTrades.some((t) => t.symbol === symbol)) {
    pushHistoryLog(`Retry ignored for ${symbol} — not in waiting trades`);
    return;
  }
  pushHistoryLog(`Retry triggered for ${symbol} — setting status to loading, starting poll...`);
  symbolHistoryStatus[symbol] = { status: "loading", candleCount: 0 };
  checkSymbolHistoryStatus(symbol);
}

// Dismiss AI suggestion for a symbol (user clicks Dismiss)
export function dismissAiSuggestion(symbol: string) {
  for (let i = aiSuggestions.length - 1; i >= 0; i--) {
    if (aiSuggestions[i].symbol === symbol && !aiSuggestions[i].dismissed) {
      aiSuggestions[i].dismissed = true;
    }
  }
}

export function addWaitingTrade(trade: WaitingTrade) {

  // Don't add duplicate

  if (waitingTrades.some((t) => t.symbol === trade.symbol)) return;

  delete lastBuyCandleTime[trade.symbol];
  triggerTimerFired.delete(trade.symbol);

  // Reset first-signal tracking so the loader shows correctly for this (re-)add
  symbolsWithFirstSignal.delete(trade.symbol);

  // Reset history status and kick off one-time check (non-blocking)
  delete symbolHistoryStatus[trade.symbol];
  delete niftySignalBinding[trade.symbol];
  delete recentCloses[trade.symbol];
  checkSymbolHistoryStatus(trade.symbol);

  // Clean up stale state before adding new trade
  cleanupStaleState();

  // Stamp the known strategy name so it shows at initialization, not only
  // on a later switch.
  if (lastLoggedStrategyName && !trade.logs?.some((l) => l.startsWith("Strategy:"))) {
    trade.logs = [...(trade.logs || []), `Strategy: ${lastLoggedStrategyName}`];
  }

  waitingTrades = [trade, ...waitingTrades];

  persistState();

  tryAddActiveStrategySymbol(trade.symbol);

  ensureEngineRunning();

}

export function updateWaitingTrade(trade: WaitingTrade) {
  const idx = waitingTrades.findIndex((t) => t.symbol === trade.symbol);
  if (idx === -1) return false;
  // Preserve existing logs, replace everything else
  const existingLogs = waitingTrades[idx].logs;
  waitingTrades = waitingTrades.map((t, i) =>
    i === idx ? { ...trade, logs: existingLogs } : t
  );
  persistState();
  return true;
}

export function activateWaitingTradeFromClient(symbol: string, entryPrice: string, logLine: string, candleSize?: number) {
  const trade = waitingTrades.find((t) => t.symbol === symbol);
  if (!trade) return;

  // Time range guard
  if (trade.rangeEnabled) {
    const timeMatch = logLine.match(/at (\d{2}:\d{2})/);
    if (timeMatch) {
      const cMin = toMinutes(timeMatch[1]);
      const rangeStart = toMinutes12h(trade.timeFrom, trade.timeFromAmpm);
      const rangeEnd = toMinutes12h(trade.timeTo, trade.timeToAmpm);
      if (cMin >= 0 && (cMin < rangeStart || cMin > rangeEnd)) {
        addLogToWaiting(symbol, `BUY skipped – outside time range (${trade.timeFrom} ${trade.timeFromAmpm} – ${trade.timeTo} ${trade.timeToAmpm}) for ₹${entryPrice} at ${timeMatch[1]}`);
        persistState();
        return;
      }
    }
  }

  // buyOverride guard
  if (trade.buyOverride != null && trade.buyOverride > 0 && typeof candleSize === "number" && candleSize >= trade.buyOverride) {
    const timeMatch = logLine.match(/at (.+)$/);
    const atTime = timeMatch ? timeMatch[1] : "";
    addLogToWaiting(symbol, `BUY ignored – candle size ${candleSize.toFixed(2)} >= buyOverride ${trade.buyOverride} at ${atTime}`);
    persistState();
    return;
  }

  activateWaitingTrade(symbol, entryPrice, logLine);
  delete pendingBuyBuffer[symbol];
  setPendingSkippedBuy(symbol, false);
  persistState();
}

export async function forceBuyWaitingTrade(symbol: string) {
  const trade = waitingTrades.find((t) => t.symbol === symbol);
  if (!trade) return;

  // Prefer the engine's live LTP — the network fetch is only a fallback and
  // is time-boxed so a dead feed server can't leave the request hanging.
  let entryPrice = Number.isFinite(latestKnownLtp[symbol]) && latestKnownLtp[symbol] > 0
    ? String(latestKnownLtp[symbol])
    : "0";
  if (entryPrice === "0") try {
    const res = await fetch(`${API_URL}/prices?symbols=${encodeURIComponent(symbol)}`, { signal: AbortSignal.timeout(3000) });
    const prices = await res.json();
    if (Array.isArray(prices) && prices.length > 0 && prices[0]?.ltp) {
      entryPrice = String(prices[0].ltp);
    }
  } catch { /* fallback to 0 */ }

  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  const timeStr = `${hh}:${mm}:${ss}`;
  const logLine = `FORCE BUY triggered for ₹${entryPrice} at ${timeStr}`;

  activateWaitingTrade(symbol, entryPrice, logLine);
  delete pendingBuyBuffer[symbol];
  setPendingSkippedBuy(symbol, false);
  persistState();
}

export async function forceBuyActiveTrade(symbol: string) {
  const trade = activeTrades.find((t) => t.symbol === symbol && t.status === "ACTIVE" && !t.inPosition);
  if (!trade) return;

  let entryPrice = Number.isFinite(latestKnownLtp[symbol]) && latestKnownLtp[symbol] > 0
    ? String(latestKnownLtp[symbol])
    : "0";
  if (entryPrice === "0") try {
    const res = await fetch(`${API_URL}/prices?symbols=${encodeURIComponent(symbol)}`, { signal: AbortSignal.timeout(3000) });
    const prices = await res.json();
    if (Array.isArray(prices) && prices.length > 0 && prices[0]?.ltp) {
      entryPrice = String(prices[0].ltp);
    }
  } catch { /* fallback to 0 */ }

  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  const timeStr = `${hh}:${mm}:${ss}`;
  const logLine = `FORCE BUY triggered for ₹${entryPrice} at ${timeStr}`;

  updateActiveTradeBuy(symbol, entryPrice, logLine);
  delete pendingBuyBuffer[symbol];
  setPendingSkippedBuy(symbol, false);
  persistState();
}

export async function manualEndCycle(symbol: string) {
  const trade = activeTrades.find((t) => t.symbol === symbol && t.status === "ACTIVE" && t.inPosition);
  if (!trade) return;

  let exitPrice = Number.isFinite(latestKnownLtp[symbol]) && latestKnownLtp[symbol] > 0
    ? String(latestKnownLtp[symbol])
    : "0";
  if (exitPrice === "0") try {
    const res = await fetch(`${API_URL}/prices?symbols=${encodeURIComponent(symbol)}`, { signal: AbortSignal.timeout(3000) });
    const prices = await res.json();
    if (Array.isArray(prices) && prices.length > 0 && prices[0]?.ltp) {
      exitPrice = String(prices[0].ltp);
    }
  } catch { /* fallback to 0 */ }

  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  const timeStr = `${hh}:${mm}:${ss}`;
  const logLine = `MANUAL END CYCLE — SELL for ₹${exitPrice} at ${timeStr}`;

  completeCycleWithoutExit(symbol, exitPrice, logLine);
  persistState();
}

export function setAutoTriggerBuyPrice(symbol: string, triggerPrice: number, mode?: "on" | "below"): boolean {
  const dir = mode === "below" ? "below" : "on";
  const modeLabel = dir === "below" ? "BELOW" : "ON";
  const waiting = waitingTrades.find((t) => t.symbol === symbol);
  if (waiting) {
    waiting.autoTriggerBuyPrice = triggerPrice;
    waiting.autoTriggerBuyMode = dir;
    addLogToWaiting(symbol, `Auto Trigger Buy set to ₹${triggerPrice} (${modeLabel})`);
    persistState();
    return true;
  }
  const active = activeTrades.find((t) => t.symbol === symbol && t.status === "ACTIVE");
  if (active) {
    active.autoTriggerBuyPrice = triggerPrice;
    active.autoTriggerBuyMode = dir;
    addLogToActive(symbol, `Auto Trigger Buy set to ₹${triggerPrice} (${modeLabel})`);
    persistState();
    return true;
  }
  return false;
}

export function resetAutoTriggerBuyPrice(symbol: string): boolean {
  const waiting = waitingTrades.find((t) => t.symbol === symbol);
  if (waiting) {
    delete waiting.autoTriggerBuyPrice;
    delete waiting.autoTriggerBuyMode;
    addLogToWaiting(symbol, `Auto Trigger Buy reset (cleared)`);
    persistState();
    return true;
  }
  const active = activeTrades.find((t) => t.symbol === symbol && t.status === "ACTIVE");
  if (active) {
    delete active.autoTriggerBuyPrice;
    delete active.autoTriggerBuyMode;
    addLogToActive(symbol, `Auto Trigger Buy reset (cleared)`);
    persistState();
    return true;
  }
  return false;
}

export function setAutoExecuteExitPrice(symbol: string, triggerPrice: number): boolean {
  const active = activeTrades.find((t) => t.symbol === symbol && t.status === "ACTIVE" && t.inPosition);
  if (!active) return false;
  active.autoExecuteExitPrice = triggerPrice;
  delete active.autoExecuteExitDir;
  addLogToActive(symbol, `Auto Execute Exit set to ₹${triggerPrice}`);
  persistState();
  return true;
}

export function resetAutoExecuteExitPrice(symbol: string): boolean {
  const active = activeTrades.find((t) => t.symbol === symbol && t.status === "ACTIVE");
  if (!active) return false;
  delete active.autoExecuteExitPrice;
  delete active.autoExecuteExitDir;
  addLogToActive(symbol, `Auto Execute Exit reset (cleared)`);
  persistState();
  return true;
}

export function cancelWaitingTrade(symbol: string) {

  waitingTrades = waitingTrades.filter((t) => t.symbol !== symbol);

  delete pendingBuyBuffer[symbol];
  delete lastHandledSignalKey[symbol];
  delete lastBuyCandleTime[symbol];
  delete niftySignalBinding[symbol];
  delete recentCloses[symbol];
  delete boundLastOptionCandleTime[symbol];
  delete boundLastSeenCandle[symbol];
  delete boundLastTickLtp[symbol];
  delete lastLoggedSlLevel[symbol];
  delete lastLoggedSlLevel[`${symbol}-std`];

  setAiSymbolEnabled(symbol, false);

  persistState();

  tryRemoveActiveStrategySymbol(symbol);

}



export function manualExit(symbol: string, exitPrice: string, lastCandleTime: string) {

  // Send real SELL order to broker if in position
  const tradeToExit = activeTrades.find((t) => t.symbol === symbol && t.status === "ACTIVE" && t.inPosition);
  if (tradeToExit) {
    sendBrokerOrder(symbol, getTradeQty(tradeToExit), "SELL");
  }

  activeTrades = activeTrades.map((trade) => {

    if (trade.symbol !== symbol || trade.status !== "ACTIVE") return trade;



    const exitLog = trade.inPosition

      ? `SELL manually for ₹${exitPrice} at ${lastCandleTime}`

      : `EXIT  at ${lastCandleTime}`;



    const entry = Number(trade.entryPrice);

    const exit = Number(exitPrice);

    const qty = trade.lotSize * trade.lotValue;

    const currentCyclePnl = trade.inPosition && Number.isFinite(exit) && Number.isFinite(entry)

      ? (exit - entry) * qty

      : 0;

    const totalPnl = trade.pnl + currentCyclePnl;



    const pnlLog = `Trade P/L: ${currentCyclePnl.toFixed(2)}`;

    const finalLogs = [...trade.logs, exitLog, pnlLog];



    addHistoryEntry(trade.symbol, totalPnl, finalLogs, buildConfigSnapshot(trade));



    return {

      ...trade, exitPrice, exitTime: lastCandleTime, status: "COMPLETED" as const,

      inPosition: false, pnl: totalPnl, logs: finalLogs,

      watchdogMaxGain: 0, watchdogArmedCheckpoint: undefined,

    };

  });



  // Remove completed trades

  activeTrades = activeTrades.filter((t) => !(t.symbol === symbol && t.status === "COMPLETED"));

  if (lastCandleTime) {
    lastHandledSignalKey[symbol] = `EXIT-${lastCandleTime}`;
  } else {
    delete lastHandledSignalKey[symbol];
  }
  delete lastBuyCandleTime[symbol];

  persistState();

  tryRemoveActiveStrategySymbol(symbol);

}



export function removeCompletedTrade(symbol: string) {

  activeTrades = activeTrades.filter((t) => t.symbol !== symbol);

  delete pendingBuyBuffer[symbol];
  delete lastHandledSignalKey[symbol];
  delete lastBuyCandleTime[symbol];
  delete niftySignalBinding[symbol];
  delete recentCloses[symbol];
  delete boundLastOptionCandleTime[symbol];
  delete boundLastSeenCandle[symbol];
  delete boundLastTickLtp[symbol];
  delete lastLoggedSlLevel[symbol];
  delete lastLoggedSlLevel[`${symbol}-std`];

  setAiSymbolEnabled(symbol, false);

  persistState();

  tryRemoveActiveStrategySymbol(symbol);

}



export function clearHistory() {

  tradeHistory = [];

  persistHistory();

}



export function removeHistoryEntry(id: string) {

  tradeHistory = tradeHistory.filter((t) => t.id !== id);

  persistHistory();

}



// ─── Watchlist (server-persisted) ───

export function getWatchlist(): string[] {
  return watchlist;
}

export function addWatchlistSymbol(symbol: string) {
  if (watchlist.includes(symbol)) return;
  watchlist = [...watchlist, symbol];
  persistState();
}

export function removeWatchlistSymbol(symbol: string) {
  watchlist = watchlist.filter((s) => s !== symbol);
  persistState();
}

export function ensureEngineRunning() {

  if (engineRunning) return;

  engineRunning = true;

  console.log("[trade-engine] Starting server-side timer loop");

  intervalId = setInterval(tick, 1000);

}



export function stopEngine() {

  if (intervalId) {

    clearInterval(intervalId);

    intervalId = null;

  }

  engineRunning = false;

  console.log("[trade-engine] Stopped server-side timer loop");

}



// Load persisted state and auto-start the engine when this module is first imported on the server
// Skip during `next build` to prevent the build worker from crashing
if (process.env.NEXT_PHASE !== 'phase-production-build') {
  loadState();
  loadAiSettingsFromDisk();
  ensureEngineRunning();
  // On startup, detect which broker is logged in and sync strategy symbols
  detectActiveBroker();
  syncActiveStrategySymbols();
}

