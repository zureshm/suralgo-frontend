"use client";

import React, { createContext, useContext, useCallback, useEffect, useMemo, useRef, useState } from "react";

// Deep content compare — lets syncFromServer keep stable references so
// unchanged server state doesn't re-render consumers every 1s poll.
const sameContent = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

type TradeSelection = {
  symbol: string;
  price: string;
} | null;

export type WaitingTrade = {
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
  scalpDog?: boolean;
};

// active trade shown in top running-trade card after strategy triggers it
export type ActiveTrade = {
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
  scalpDog?: boolean;
};

export type AiSuggestion = {
  symbol: string;
  type: "ENTRY_BLOCKED" | "EXIT_SUGGESTED" | "REGIME_CAUTION";
  marketRegime: string;
  confidence: number;
  reason: string;
  timestamp: string;
  dismissed: boolean;
};

export type TradeHistoryItem = {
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

type TradeConfigSnapshotSource = {
  numberOfTrades: number;
  stopLossNumberEnabled: boolean;
  stopLossNumber: number;
  trailingStopLossEnabled: boolean;
  trailingStopLossSteps: number;
  stopLossPercentageEnabled?: boolean;
  stopLossPercentage?: number;
  targetPointsEnabled: boolean;
  targetPoints: number;
  trailingAfterTargetEnabled: boolean;
  trailingAfterTarget: number;
  minToHoldEnabled: boolean;
  minToHold: number;
  minToHoldTrigger: number;
  minToHoldMode?: "live" | "candleClose";
  minToHoldArmMode?: "live" | "candleClose";
  sellWhenLossCandlesEnabled: boolean;
  sellWhenLossCandles: number;
};

const buildTradeConfigSnapshot = (
  trade: TradeConfigSnapshotSource
): TradeHistoryItem["config"] => ({
  numberOfTrades: trade.numberOfTrades,
  stopLossNumberEnabled: Boolean(trade.stopLossNumberEnabled),
  stopLossNumber: trade.stopLossNumberEnabled ? trade.stopLossNumber : undefined,
  trailingStopLossEnabled: Boolean(trade.trailingStopLossEnabled),
  trailingStopLossSteps: trade.trailingStopLossEnabled ? trade.trailingStopLossSteps : undefined,
  stopLossPercentageEnabled: Boolean(trade.stopLossPercentageEnabled),
  stopLossPercentage: trade.stopLossPercentageEnabled ? trade.stopLossPercentage : undefined,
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
});

type TradeStoreValue = {
  selection: TradeSelection;
  setSelection: (s: TradeSelection) => void;
  forceBuyEnabled: boolean;
  setForceBuyEnabled: (v: boolean) => void;
  desktopViewEnabled: boolean;
  setDesktopViewEnabled: (v: boolean) => void;

  waitingTrades: WaitingTrade[];
  addWaitingTradeFromSelection: () => void;
  removeWaitingTrade: (symbol: string) => void;

  // active trades shown in the running trade card
  activeTrades: ActiveTrade[];

  // move a waiting trade to active when strategy triggers
  activateWaitingTrade: (symbol: string, entryPrice: string, logLine: string) => void;
  // close an active trade when strategy gives SELL
  completeActiveTrade: (symbol: string, exitPrice: string, logLine: string) => void;
  // complete a cycle without exiting (for stop loss/target hits)
  completeCycleWithoutExit: (symbol: string, exitPrice: string, logLine: string) => void;
  // update active trade with new buy signal
  updateActiveTradeBuy: (symbol: string, entryPrice: string, logLine: string) => void;
  // remove active trade completely
  removeActiveTrade: (symbol: string) => void;
  // log manual exit before removing trade
  logManualExit: (symbol: string, exitPrice: string, pnl: number, lastCandleTime: string) => void;
  // remove trade and free symbol
  removeTradeAndFreeSymbol: (symbol: string) => void;
  // append a log line to a waiting trade
  addLogToWaitingTrade: (symbol: string, log: string) => void;
  // append a log line to an active trade
  addLogToActiveTrade: (symbol: string, log: string) => void;
  // trailing-after-target helpers
  activateTrailingAfterTarget: (symbol: string, price: number, timeLabel: string) => void;
  updateTrailingHighWatermark: (symbol: string, price: number) => void;
  // wait-after-sell helper
  updateLastSellCandleTime: (symbol: string, candleTime: string) => void;

  tradeHistory: TradeHistoryItem[];
  addTradeHistoryEntry: (entry: TradeHistoryItem) => void;
  removeTradeHistoryEntry: (id: string) => void;
  clearTradeHistory: () => void;

  // strategy timing
  getLastStrategyCandleTime: () => string;
  setLastStrategyCandleTime: (time: string) => void;

  // server-side engine sync
  syncFromServer: (state: {
    waitingTrades: WaitingTrade[];
    activeTrades: ActiveTrade[];
    tradeHistory: TradeHistoryItem[];
    lastStrategyCandleTime: string;
    symbolsWithFirstSignal?: string[];
    symbolHistoryStatus?: Record<string, { status: string; candleCount: number }>;
    aiSuggestions?: AiSuggestion[];
    aiGuardActive?: boolean;
    aiSymbolEnabled?: Record<string, boolean>;
    aiRegime?: Record<string, { regime: string; confidence: number }>;
    niftySignalBinding?: Record<string, string>;
    scalpingWatchdogArmed?: boolean;
  }) => void;

  // Scalp Dog — master switch armed (watchdog + scalping both ON)
  scalpingWatchdogArmed: boolean;

  // AI Guard
  aiSuggestions: AiSuggestion[];
  aiGuardActive: boolean;
  aiSymbolEnabled: Record<string, boolean>;
  aiRegime: Record<string, { regime: string; confidence: number }>;

  // "Use Nifty" bindings — symbol → FAKE_CE | FAKE_PE
  niftySignalBindings: Record<string, string>;

  // symbols that have received at least one valid signal (loader tracking)
  initializedSymbols: Set<string>;
  // per-symbol history fetch status from feed server
  symbolHistoryStatus: Record<string, { status: string; candleCount: number }>;
};

const TradeStoreContext = createContext<TradeStoreValue | null>(null);

function readFormField(symbol: string, field: string, fallback: unknown) {
  try {
    const saved = localStorage.getItem("tradeForm_" + symbol);
    if (!saved) return fallback;
    const data = JSON.parse(saved);
    return data[field] ?? fallback;
  } catch {
    return fallback;
  }
}

function readFormNumber(symbol: string, field: string, fallback: number) {
  const raw = readFormField(symbol, field, fallback);
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

function readFormBool(symbol: string, field: string, fallback: boolean) {
  const raw = readFormField(symbol, field, fallback);
  return Boolean(raw ?? fallback);
}

function readFormString(symbol: string, field: string, fallback: string) {
  return String(readFormField(symbol, field, fallback));
}

export function TradeStoreProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [selection, setSelection] = useState<TradeSelection>(null);
  const [forceBuyEnabled, setForceBuyEnabledState] = useState(false);
  const [desktopViewEnabled, setDesktopViewEnabledState] = useState(false);

  // Hydrate desktop view + force buy preferences from localStorage (client-only)
  useEffect(() => {
    try {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setDesktopViewEnabledState(localStorage.getItem("dummy_desktopView") === "1");
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setForceBuyEnabledState(localStorage.getItem("dummy_forceBuy") === "1");
    } catch {}
  }, []);

  const setDesktopViewEnabled = useCallback((v: boolean) => {
    setDesktopViewEnabledState(v);
    try {
      localStorage.setItem("dummy_desktopView", v ? "1" : "0");
    } catch {}
  }, []);

  const setForceBuyEnabled = useCallback((v: boolean) => {
    setForceBuyEnabledState(v);
    try {
      localStorage.setItem("dummy_forceBuy", v ? "1" : "0");
    } catch {}
  }, []);

  // Server JSON file is the single source of truth — start empty, syncFromServer fills it
  const [waitingTrades, setWaitingTrades] = useState<WaitingTrade[]>([]);
  const [activeTrades, setActiveTrades] = useState<ActiveTrade[]>([]);
  const [tradeHistory, setTradeHistory] = useState<TradeHistoryItem[]>([]);
  const [initializedSymbols, setInitializedSymbols] = useState<Set<string>>(new Set());
  const [symbolHistoryStatus, setSymbolHistoryStatus] = useState<Record<string, { status: string; candleCount: number }>>({});
  const [aiSuggestions, setAiSuggestions] = useState<AiSuggestion[]>([]);
  const [aiGuardActive, setAiGuardActive] = useState(false);
  const [aiSymbolEnabled, setAiSymbolEnabled] = useState<Record<string, boolean>>({});
  const [niftySignalBindings, setNiftySignalBindings] = useState<Record<string, string>>({});
  const [scalpingWatchdogArmed, setScalpingWatchdogArmed] = useState(false);
  const [aiRegime, setAiRegime] = useState<Record<string, { regime: string; confidence: number }>>({});

  // Track whether we've done the initial sync from server
  const initialSyncDone = useRef(false);

  // Pending exits — prevents sync from re-adding trades that were just exited locally
  const pendingExits = useRef<Set<string>>(new Set());

  // Pending history deletes — prevents sync from overwriting optimistic local deletions
  const pendingHistoryDeletes = useRef<Set<string>>(new Set());
  const pendingClearAll = useRef(false);

  // strategy timing (ref to avoid re-render cascade every second)
  const lastStrategyCandleTimeRef = useRef<string>("");
  const getLastStrategyCandleTime = useCallback(() => lastStrategyCandleTimeRef.current, []);
  const setLastStrategyCandleTime = useCallback((time: string) => {
    lastStrategyCandleTimeRef.current = time;
  }, []);

  const addWaitingTradeFromSelection = useCallback(() => {
    if (!selection) return;
    const alreadyExists = waitingTrades.some((trade) => trade.symbol === selection.symbol);

    const sym = selection.symbol;
    const newTrade = {
      symbol: sym,
      price: selection.price,
      stateText: "...WAITING",
      logs: ["Strategy initialized - waiting for signals"] as string[],
      lotSize: readFormNumber(sym, "lotSize", sym.startsWith("SENSEX") ? 20 : 65),
      lotValue: readFormNumber(sym, "lotValue", 1),
      numberOfTrades: readFormNumber(sym, "numberOfTrades", 3),
      stopLossNumberEnabled: readFormBool(sym, "stopLossNumberEnabled", true),
      stopLossNumber: readFormNumber(sym, "stopLossNumber", 15),
      trailingStopLossEnabled: readFormBool(sym, "trailingStopLossEnabled", false),
      trailingStopLossSteps: readFormNumber(sym, "trailingStopLossSteps", 5),
      stopLossPercentageEnabled: readFormBool(sym, "stopLossPercentageEnabled", false),
      stopLossPercentage: readFormNumber(sym, "stopLossPercentage", 10),
      slMode: readFormString(sym, "slMode", "live") as "live" | "candleClose",
      targetPointsEnabled: readFormBool(sym, "targetPointsEnabled", true),
      targetPoints: readFormNumber(sym, "targetPoints", 20),
      targetMode: readFormString(sym, "targetMode", "live") as "live" | "candleClose",
      minToHoldEnabled: readFormBool(sym, "minToHoldEnabled", false),
      minToHold: readFormNumber(sym, "minToHold", 8),
      minToHoldTrigger: readFormNumber(sym, "minToHoldTrigger", 2),
      minToHoldTrailing: readFormBool(sym, "minToHoldTrailing", false),
      minToHoldMode: (readFormString(sym, "minToHoldMode", "live") as "live" | "candleClose"),
      minToHoldArmMode: (readFormString(sym, "minToHoldArmMode", "live") as "live" | "candleClose"),
      trailingAfterTargetEnabled: readFormBool(sym, "trailingAfterTargetEnabled", false),
      trailingAfterTarget: readFormNumber(sym, "trailingAfterTarget", 15),
      trailingMode: readFormString(sym, "trailingMode", "live") as "live" | "candleClose",
      rangeEnabled: readFormBool(sym, "rangeEnabled", false),
      timeFrom: readFormString(sym, "timeFrom", "10:00"),
      timeFromAmpm: readFormString(sym, "timeFromAmpm", "am"),
      timeTo: readFormString(sym, "timeTo", "02:45"),
      timeToAmpm: readFormString(sym, "timeToAmpm", "pm"),
      buyOverride: (() => {
        try {
          const saved = localStorage.getItem("tradeForm_" + sym);
          if (!saved) return undefined;
          const data = JSON.parse(saved);
          if (!data.waitStrategyEnabled) return undefined;
          const v = Number(data.buyOverrideSize);
          return Number.isFinite(v) && v > 0 ? v : undefined;
        } catch {
          return undefined;
        }
      })(),
      waitAfterSellEnabled: readFormBool(sym, "waitAfterSellEnabled", true),
      waitAfterSellCandles: readFormNumber(sym, "waitAfterSellCandles", 8),
      sellWhenLossCandlesEnabled: readFormBool(sym, "sellWhenLossCandlesEnabled", false),
      sellWhenLossCandles: readFormNumber(sym, "sellWhenLossCandles", 5),
      maxProfitLossEnabled: readFormBool(sym, "maxProfitLossEnabled", false),
      maxProfit: readFormNumber(sym, "maxProfit", 1100),
      maxLoss: readFormNumber(sym, "maxLoss", 900),
      reEntryAfterTargetEnabled: readFormBool(sym, "reEntryAfterTargetEnabled", false),
      reEntryStartCandle: readFormNumber(sym, "reEntryStartCandle", 1),
      reEntryCandles: readFormNumber(sym, "reEntryCandles", 5),
      reEntryPoints: readFormNumber(sym, "reEntryPoints", 3),
      reEntryPeakCandles: readFormNumber(sym, "reEntryPeakCandles", 30),
      reEntryStopLossEnabled: readFormBool(sym, "reEntryStopLossEnabled", true),
      reEntryStopLoss: readFormNumber(sym, "reEntryStopLoss", 5),
      reEntryAsTrailingEnabled: readFormBool(sym, "reEntryAsTrailingEnabled", true),
      reEntryTrailingPoints: readFormNumber(sym, "reEntryTrailingPoints", 10),
      reEntryMinTargetEnabled: readFormBool(sym, "reEntryMinTargetEnabled", false),
      reEntryMinTargetPoints: readFormNumber(sym, "reEntryMinTargetPoints", 8),
      reEntryMinTargetTrigger: readFormNumber(sym, "reEntryMinTargetTrigger", 2),
      reEntryMinTargetTrailing: readFormBool(sym, "reEntryMinTargetTrailing", false),
      pendingSkippedBuy: false,
      signalReEntryEnabled: (() => {
        try {
          const saved = localStorage.getItem('tradeForm_' + sym);
          if (!saved) return true;
          const data = JSON.parse(saved);
          return Boolean(data.signalReEntryEnabled ?? true);
        } catch { return true; }
      })(),
      triggerTimerEnabled: readFormBool(sym, "triggerTimerEnabled", false),
      triggerTimeEnabled: readFormBool(sym, "triggerTimeEnabled", true),
      triggerPriceEnabled: readFormBool(sym, "triggerPriceEnabled", true),
      triggerHours: readFormNumber(sym, "triggerHours", 9),
      triggerMinutes: readFormNumber(sym, "triggerMinutes", 15),
      triggerSeconds: readFormNumber(sym, "triggerSeconds", 10),
      triggerMinPrice: readFormNumber(sym, "triggerMinPrice", 100),
      triggerMaxPrice: readFormNumber(sym, "triggerMaxPrice", 400),
    };

    if (alreadyExists) {
      // Update: replace trade config but preserve existing logs
      setWaitingTrades((prev) =>
        prev.map((t) => t.symbol === sym ? { ...newTrade, logs: t.logs } : t)
      );
    } else {
      // New: prepend
      setWaitingTrades([newTrade, ...waitingTrades]);
    }
    setSelection(null);
  }, [selection, waitingTrades]);

  const removeWaitingTrade = useCallback((symbol: string) => {
    const newWaitingTrades = waitingTrades.filter(
      (trade) => trade.symbol !== symbol
    );
    setWaitingTrades(newWaitingTrades);
    localStorage.removeItem("tradeForm_" + symbol);
  }, [waitingTrades]);

  const addLogToWaitingTrade = useCallback((symbol: string, log: string) => {
    setWaitingTrades((prev) =>
      prev.map((t) =>
        t.symbol === symbol ? { ...t, logs: [...t.logs, log] } : t
      )
    );
  }, []);

  // move a waiting trade to active after strategy signal
  const activateWaitingTrade = useCallback((
    symbol: string,
    entryPrice: string,
    logLine: string
  ) => {
    const tradeToActivate = waitingTrades.find((t) => t.symbol === symbol);
    if (!tradeToActivate) return;

    const newActiveTrade: ActiveTrade = {
      symbol: tradeToActivate.symbol,
      entryPrice,
      pnl: 0,
      logs: [...tradeToActivate.logs, logLine],
      lotSize: tradeToActivate.lotSize,
      lotValue: tradeToActivate.lotValue,
      numberOfTrades: tradeToActivate.numberOfTrades,
      stopLossNumberEnabled: tradeToActivate.stopLossNumberEnabled,
      stopLossNumber: tradeToActivate.stopLossNumber,
      trailingStopLossEnabled: tradeToActivate.trailingStopLossEnabled,
      trailingStopLossSteps: tradeToActivate.trailingStopLossSteps,
      stopLossPercentageEnabled: tradeToActivate.stopLossPercentageEnabled,
      stopLossPercentage: tradeToActivate.stopLossPercentage,
      slMode: tradeToActivate.slMode,
      targetPointsEnabled: tradeToActivate.targetPointsEnabled,
      targetPoints: tradeToActivate.targetPoints,
      targetMode: tradeToActivate.targetMode,
      minToHoldEnabled: tradeToActivate.minToHoldEnabled,
      minToHold: tradeToActivate.minToHold,
      minToHoldTrigger: tradeToActivate.minToHoldTrigger,
      minToHoldTrailing: tradeToActivate.minToHoldTrailing,
      minToHoldMode: tradeToActivate.minToHoldMode,
      minToHoldArmMode: tradeToActivate.minToHoldArmMode,
      trailingAfterTargetEnabled: tradeToActivate.trailingAfterTargetEnabled,
      trailingAfterTarget: tradeToActivate.trailingAfterTarget,
      trailingMode: tradeToActivate.trailingMode,
      trailingTrailActive: false,
      trailingHighWatermark: undefined,
      trailingSlHighWatermark: Number(entryPrice),
      minTargetHighWatermark: undefined,
      minTargetLockedPrice: undefined,
      rangeEnabled: tradeToActivate.rangeEnabled,
      timeFrom: tradeToActivate.timeFrom,
      timeFromAmpm: tradeToActivate.timeFromAmpm,
      timeTo: tradeToActivate.timeTo,
      timeToAmpm: tradeToActivate.timeToAmpm,
      inPosition: true,
      completedCycles: 0,
      buyOverride: tradeToActivate.buyOverride,
      entryTime: logLine.includes("at ") ? logLine.split("at ")[1] : undefined,
      exitTime: undefined,
      exitPrice: undefined,
      status: "ACTIVE",
      waitAfterSellEnabled: tradeToActivate.waitAfterSellEnabled,
      waitAfterSellCandles: tradeToActivate.waitAfterSellCandles,
      sellWhenLossCandlesEnabled: tradeToActivate.sellWhenLossCandlesEnabled,
      sellWhenLossCandles: tradeToActivate.sellWhenLossCandles,
      lastSellCandleTime: undefined,
      maxProfitLossEnabled: tradeToActivate.maxProfitLossEnabled,
      maxProfit: tradeToActivate.maxProfit,
      maxLoss: tradeToActivate.maxLoss,
      reEntryAfterTargetEnabled: tradeToActivate.reEntryAfterTargetEnabled,
      reEntryStartCandle: tradeToActivate.reEntryStartCandle ?? 1,
      reEntryCandles: tradeToActivate.reEntryCandles,
      reEntryPoints: tradeToActivate.reEntryPoints,
      reEntryPeakCandles: tradeToActivate.reEntryPeakCandles ?? 30,
      reEntryStopLossEnabled: tradeToActivate.reEntryStopLossEnabled,
      reEntryStopLoss: tradeToActivate.reEntryStopLoss,
      reEntryAsTrailingEnabled: tradeToActivate.reEntryAsTrailingEnabled,
      reEntryTrailingPoints: tradeToActivate.reEntryTrailingPoints,
      reEntryMinTargetEnabled: tradeToActivate.reEntryMinTargetEnabled,
      reEntryMinTargetPoints: tradeToActivate.reEntryMinTargetPoints,
      reEntryMinTargetTrigger: tradeToActivate.reEntryMinTargetTrigger,
      reEntryMinTargetTrailing: tradeToActivate.reEntryMinTargetTrailing,
      isReEntryCycle: false,
      pendingSkippedBuy: false,
      signalReEntryEnabled: tradeToActivate.signalReEntryEnabled,
      signalReEntryArmed: false,
      triggerTimerEnabled: tradeToActivate.triggerTimerEnabled,
      triggerTimeEnabled: tradeToActivate.triggerTimeEnabled,
      triggerPriceEnabled: tradeToActivate.triggerPriceEnabled,
      triggerHours: tradeToActivate.triggerHours,
      triggerMinutes: tradeToActivate.triggerMinutes,
      triggerSeconds: tradeToActivate.triggerSeconds,
      triggerMinPrice: tradeToActivate.triggerMinPrice,
      triggerMaxPrice: tradeToActivate.triggerMaxPrice,
    };

    setActiveTrades((prev) => [...prev, newActiveTrade]);
    setWaitingTrades((prev) => prev.filter((t) => t.symbol !== symbol));
  }, [waitingTrades]);

  const appendTradeHistoryEntry = useCallback((
    symbol: string,
    pnl: number,
    logs: string[],
    config?: TradeHistoryItem["config"]
  ) => {
    setTradeHistory((historyPrev) => {
      const latest = historyPrev[0];
      const lastLog = logs[logs.length - 1] ?? "";
      const latestLastLog = latest?.logs?.[latest.logs.length - 1] ?? "";

      const now = Date.now();
      const latestCreatedAt = latest?.createdAt ? new Date(latest.createdAt).getTime() : 0;
      const timeDiffMs = now - latestCreatedAt;

      if (
        latest &&
        latest.symbol === symbol &&
        latest.pnl === pnl &&
        latest.logs.length === logs.length &&
        latestLastLog === lastLog &&
        timeDiffMs < 2000
      ) {
        return historyPrev;
      }

      const historyEntry: TradeHistoryItem = {
        id: `${symbol}-${Date.now()}`,
        symbol,
        pnl,
        logs,
        createdAt: new Date().toISOString(),
        config,
      };
      return [historyEntry, ...historyPrev];
    });
  }, []);

  const addTradeHistoryEntry = useCallback((entry: TradeHistoryItem) => {
    appendTradeHistoryEntry(entry.symbol, entry.pnl, entry.logs, entry.config);
  }, [appendTradeHistoryEntry]);

  // close an active trade when strategy gives SELL and accumulate pnl
  const completeActiveTrade = useCallback((
    symbol: string,
    exitPrice: string,
    logLine: string
  ) => {
    setActiveTrades((prev) => {
      const next = prev.map((trade) => {
        if (trade.symbol !== symbol || trade.status !== "ACTIVE") {
          return trade;
        }

        const entry = Number(trade.entryPrice);
        const exit = Number(exitPrice);

        if (Number.isNaN(entry) || Number.isNaN(exit)) {
          return {
            ...trade,
            logs: [...trade.logs, logLine, "Trade P/L: invalid price data"],
          };
        }

        const qty = trade.lotSize * trade.lotValue;
        const cyclePnl = (exit - entry) * qty;
        const totalPnl = trade.pnl + cyclePnl;
        const newCompletedCycles = trade.completedCycles + 1;

        if (newCompletedCycles >= trade.numberOfTrades) {
          const finalLogs = [
            ...trade.logs,
            logLine,
            `Trade P/L: ${cyclePnl.toFixed(2)}`,
            `Completed ${newCompletedCycles}/${trade.numberOfTrades} trades - Auto-exiting`,
          ];

          appendTradeHistoryEntry(trade.symbol, totalPnl, finalLogs, buildTradeConfigSnapshot(trade));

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
            trailingSlHighWatermark: undefined,
          };
        }

        return {
          ...trade,
          pnl: totalPnl,
          inPosition: false,
          completedCycles: newCompletedCycles,
          logs: [
            ...trade.logs,
            logLine,
            `Trade P/L: ${cyclePnl.toFixed(2)}`,
            `Cycle ${newCompletedCycles}/${trade.numberOfTrades} completed`,
          ],
          trailingTrailActive: false,
          trailingHighWatermark: undefined,
          trailingSlHighWatermark: undefined,
        };
      });
      return next;
    });
  }, [appendTradeHistoryEntry]);

  // complete a cycle without exiting (for stop loss/target hits)
  const completeCycleWithoutExit = useCallback((
    symbol: string,
    exitPrice: string,
    logLine: string
  ) => {
    setActiveTrades((prev) => {
      const next = prev.map((trade) => {
        if (trade.symbol !== symbol || trade.status !== "ACTIVE") {
          return trade;
        }

        const entry = Number(trade.entryPrice);
        const exit = Number(exitPrice);

        if (Number.isNaN(entry) || Number.isNaN(exit)) {
          return {
            ...trade,
            logs: [...trade.logs, logLine, "Trade P/L: invalid price data"],
          };
        }

        const qty = trade.lotSize * trade.lotValue;
        const cyclePnl = (exit - entry) * qty;
        const totalPnl = trade.pnl + cyclePnl;
        const newCompletedCycles = trade.completedCycles + 1;

        if (newCompletedCycles >= trade.numberOfTrades) {
          const finalLogs = [
            ...trade.logs,
            logLine,
            `Trade P/L: ${cyclePnl.toFixed(2)}`,
            `Completed ${newCompletedCycles}/${trade.numberOfTrades} trades - Auto-exiting`,
          ];

          appendTradeHistoryEntry(trade.symbol, totalPnl, finalLogs, buildTradeConfigSnapshot(trade));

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
            trailingSlHighWatermark: undefined,
          };
        }

        return {
          ...trade,
          pnl: totalPnl,
          inPosition: false,
          completedCycles: newCompletedCycles,
          logs: [
            ...trade.logs,
            logLine,
            `Trade P/L: ${cyclePnl.toFixed(2)}`,
            `Cycle ${newCompletedCycles}/${trade.numberOfTrades} completed (SL/Target hit - waiting for next signal)`,
          ],
          trailingTrailActive: false,
          trailingHighWatermark: undefined,
          trailingSlHighWatermark: undefined,
        };
      });
      return next;
    });
  }, [appendTradeHistoryEntry]);

  const updateActiveTradeBuy = useCallback((
    symbol: string,
    entryPrice: string,
    logLine: string
  ) => {
    setActiveTrades((prev) => {
      const next = prev.map((trade) => {
        if (trade.symbol !== symbol || trade.status !== "ACTIVE") {
          return trade;
        }
        return {
          ...trade,
          entryPrice,
          inPosition: true,
          logs: [...trade.logs, logLine],
          trailingTrailActive: false,
          trailingHighWatermark: undefined,
          trailingSlHighWatermark: Number(entryPrice),
        };
      });
      return next;
    });
  }, []);

  const removeActiveTrade = useCallback((symbol: string) => {
    setActiveTrades((prev) => prev.filter((trade) => trade.symbol !== symbol));
  }, []);

  const removeTradeAndFreeSymbol = useCallback((symbol: string) => {
    removeActiveTrade(symbol);
    if (selection?.symbol === symbol) {
      setSelection(null);
    }
    localStorage.removeItem("tradeForm_" + symbol);
  }, [removeActiveTrade, selection]);

  const addLogToActiveTrade = useCallback((symbol: string, log: string) => {
    setActiveTrades((prev) =>
      prev.map((t) =>
        t.symbol === symbol && t.status === "ACTIVE"
          ? { ...t, logs: [...t.logs, log] }
          : t
      )
    );
  }, []);

  const activateTrailingAfterTarget = useCallback((
    symbol: string,
    price: number,
    timeLabel: string
  ) => {
    setActiveTrades((prev) =>
      prev.map((t) => {
        if (t.symbol !== symbol || t.status !== "ACTIVE") return t;
        return {
          ...t,
          trailingTrailActive: true,
          trailingHighWatermark: price,
          logs: [
            ...t.logs,
            `Trailing target armed at ₹${price.toFixed(2)} on ${timeLabel}`,
          ],
        };
      })
    );
  }, []);

  const updateTrailingHighWatermark = useCallback((symbol: string, price: number) => {
    setActiveTrades((prev) =>
      prev.map((t) => {
        if (t.symbol !== symbol || t.status !== "ACTIVE") return t;
        if (!t.trailingTrailActive) return t;
        if (t.trailingHighWatermark && price <= t.trailingHighWatermark) return t;
        return { ...t, trailingHighWatermark: price };
      })
    );
  }, []);

  const updateLastSellCandleTime = useCallback((symbol: string, candleTime: string) => {
    setActiveTrades((prev) =>
      prev.map((t) => {
        if (t.symbol !== symbol || t.status !== "ACTIVE") return t;
        return { ...t, lastSellCandleTime: candleTime };
      })
    );
  }, []);

  const logManualExit = useCallback((
    symbol: string,
    exitPrice: string,
    pnl: number,
    lastCandleTime: string
  ) => {
    setActiveTrades((prev) => {
      const trade = prev.find((t) => t.symbol === symbol && t.status === "ACTIVE");
      if (trade) {
        const exitLog = trade.inPosition
          ? `SELL manually for ₹${exitPrice} at ${lastCandleTime}`
          : `EXIT  at ${lastCandleTime}`;

        const entry = Number(trade.entryPrice);
        const exit = Number(exitPrice);
        const qty = trade.lotSize * trade.lotValue;
        const currentCyclePnl = trade.inPosition && Number.isFinite(exit) && Number.isFinite(entry)
          ? (exit - entry) * qty
          : 0;

        const pnlLog = `Trade P/L: ${currentCyclePnl.toFixed(2)}`;
        const finalLogs = [...trade.logs, exitLog, pnlLog];

        appendTradeHistoryEntry(trade.symbol, pnl, finalLogs, buildTradeConfigSnapshot(trade));
      }
      // Mark as pending exit so syncFromServer won't re-add it
      pendingExits.current.add(symbol);
      setTimeout(() => { pendingExits.current.delete(symbol); }, 5000);
      // Remove the trade immediately — no COMPLETED limbo
      return prev.filter((t) => t.symbol !== symbol);
    });
  }, [appendTradeHistoryEntry]);

  const clearTradeHistory = useCallback(() => {
    pendingClearAll.current = true;
    setTradeHistory([]);
    setTimeout(() => { pendingClearAll.current = false; }, 3000);
  }, []);

  const removeTradeHistoryEntry = useCallback((id: string) => {
    pendingHistoryDeletes.current.add(id);
    setTradeHistory((prev) => prev.filter((item) => item.id !== id));
    setTimeout(() => { pendingHistoryDeletes.current.delete(id); }, 3000);
  }, []);

  const syncFromServer = useCallback((state: {
    waitingTrades: WaitingTrade[];
    activeTrades: ActiveTrade[];
    tradeHistory: TradeHistoryItem[];
    lastStrategyCandleTime: string;
    symbolsWithFirstSignal?: string[];
    symbolHistoryStatus?: Record<string, { status: string; candleCount: number }>;
    aiSuggestions?: AiSuggestion[];
    aiGuardActive?: boolean;
    aiSymbolEnabled?: Record<string, boolean>;
    aiRegime?: Record<string, { regime: string; confidence: number }>;
    niftySignalBinding?: Record<string, string>;
    scalpingWatchdogArmed?: boolean;
  }) => {
    // On first sync (page load/refresh), populate waitingTrades from server.
    // After that, waitingTrades is frontend-owned — only remove trades that
    // the server has activated.
    if (!initialSyncDone.current) {
      initialSyncDone.current = true;
      setWaitingTrades((prev) => sameContent(prev, state.waitingTrades) ? prev : state.waitingTrades);
    } else {
      setWaitingTrades((prev) => {
        const activated = new Set(state.activeTrades.map((a) => a.symbol));
        const serverBySymbol = new Map(state.waitingTrades.map((t) => [t.symbol, t]));
        const next = prev
          .filter((w) => !activated.has(w.symbol))
          .map((w) => serverBySymbol.get(w.symbol) ?? w);
        for (const s of state.waitingTrades) {
          if (!next.some((w) => w.symbol === s.symbol)) next.push(s);
        }
        return sameContent(prev, next) ? prev : next;
      });
    }
    // Merge: use server trades as base, but keep frontend-only trades that server
    // doesn't know about yet (e.g. just activated, POST hasn't reached server)
    setActiveTrades((prev) => {
      // Start from server state, but filter out trades pending local exit
      const merged = state.activeTrades.filter((t) => !pendingExits.current.has(t.symbol));
      for (const local of prev) {
        if (local.status === "COMPLETED") continue;
        if (pendingExits.current.has(local.symbol)) continue;
        if (!merged.some((s) => s.symbol === local.symbol)) {
          merged.push(local);
        }
      }
      return sameContent(prev, merged) ? prev : merged;
    });
    if (pendingClearAll.current) {
      // Don't overwrite — user just cleared all history
    } else if (pendingHistoryDeletes.current.size > 0) {
      setTradeHistory((prev) => {
        const next = state.tradeHistory.filter(
          (item) => !pendingHistoryDeletes.current.has(item.id)
        );
        return sameContent(prev, next) ? prev : next;
      });
    } else {
      setTradeHistory((prev) => sameContent(prev, state.tradeHistory) ? prev : state.tradeHistory);
    }
    if (state.lastStrategyCandleTime) {
      lastStrategyCandleTimeRef.current = state.lastStrategyCandleTime;
    }
    if (Array.isArray(state.symbolsWithFirstSignal) && state.symbolsWithFirstSignal.length > 0) {
      setInitializedSymbols((prev) => {
        const next = new Set(prev);
        for (const sym of state.symbolsWithFirstSignal!) next.add(sym);
        return next.size === prev.size ? prev : next;
      });
    }
    if (state.symbolHistoryStatus) {
      setSymbolHistoryStatus((prev) => sameContent(prev, state.symbolHistoryStatus) ? prev : state.symbolHistoryStatus!);
    }
    if (Array.isArray(state.aiSuggestions)) {
      setAiSuggestions((prev) => sameContent(prev, state.aiSuggestions) ? prev : state.aiSuggestions!);
    }
    if (typeof state.aiGuardActive === "boolean") {
      setAiGuardActive(state.aiGuardActive);
    }
    if (state.aiSymbolEnabled) {
      setAiSymbolEnabled((prev) => sameContent(prev, state.aiSymbolEnabled) ? prev : state.aiSymbolEnabled!);
    }
    if (state.aiRegime) {
      setAiRegime((prev) => sameContent(prev, state.aiRegime) ? prev : state.aiRegime!);
    }
    if (state.niftySignalBinding) {
      setNiftySignalBindings((prev) => sameContent(prev, state.niftySignalBinding) ? prev : state.niftySignalBinding!);
    }
    if (typeof state.scalpingWatchdogArmed === "boolean") {
      setScalpingWatchdogArmed(state.scalpingWatchdogArmed);
    }
  }, []);

  const value = useMemo(
    () => ({
      selection,
      initializedSymbols,
      symbolHistoryStatus,
      setSelection,
      forceBuyEnabled,
      setForceBuyEnabled,
      desktopViewEnabled,
      setDesktopViewEnabled,
      waitingTrades,
      addWaitingTradeFromSelection,
      removeWaitingTrade,
      addLogToWaitingTrade,
      activeTrades,
      activateWaitingTrade,
      completeActiveTrade,
      completeCycleWithoutExit,
      updateActiveTradeBuy,
      removeActiveTrade,
      logManualExit,
      removeTradeAndFreeSymbol,
      addLogToActiveTrade,
      activateTrailingAfterTarget,
      updateTrailingHighWatermark,
      updateLastSellCandleTime,
      tradeHistory,
      addTradeHistoryEntry,
      removeTradeHistoryEntry,
      clearTradeHistory,
      getLastStrategyCandleTime,
      setLastStrategyCandleTime,
      syncFromServer,
      aiSuggestions,
      aiGuardActive,
      aiSymbolEnabled,
      aiRegime,
      niftySignalBindings,
      scalpingWatchdogArmed,
    }),
    [
      selection, forceBuyEnabled, desktopViewEnabled, waitingTrades, activeTrades, tradeHistory,
      syncFromServer, initializedSymbols, symbolHistoryStatus, aiSuggestions,
      aiGuardActive, aiSymbolEnabled, aiRegime, niftySignalBindings,
      scalpingWatchdogArmed,
      activateWaitingTrade, addTradeHistoryEntry, addWaitingTradeFromSelection,
      completeActiveTrade, completeCycleWithoutExit, getLastStrategyCandleTime,
      logManualExit, removeTradeAndFreeSymbol, removeWaitingTrade,
      setLastStrategyCandleTime, addLogToWaitingTrade, updateActiveTradeBuy,
      removeActiveTrade, addLogToActiveTrade, activateTrailingAfterTarget,
      updateTrailingHighWatermark, updateLastSellCandleTime,
      clearTradeHistory, removeTradeHistoryEntry
    ]
  );

  return (
    <TradeStoreContext.Provider value={value}>
      {children}
    </TradeStoreContext.Provider>
  );
}

export function useTradeStore() {
  const ctx = useContext(TradeStoreContext);
  if (!ctx) {
    throw new Error("useTradeStore must be used within TradeStoreProvider");
  }
  return ctx;
}
