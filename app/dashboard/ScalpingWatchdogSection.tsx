"use client";

import React, { useEffect, useRef, useState, useMemo } from "react";
import { useTradeStore } from "../store/TradeStore";
import { useSharedWatchdogSettings } from "@/lib/useSharedWatchdogSettings";
import { getPrices } from "@/lib/getPrices";
import { sortSymbolsByPairs } from "@/lib/symbol-sort";
import { CandleData, toChartTime, isValidCandle } from "@/lib/strategy-chart";

const API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL || "http://localhost:2000";
const NIFTY50_WS_URL = process.env.NEXT_PUBLIC_NIFTY50_WS_URL || API_BASE_URL.replace(/^http/, "ws") + "/ws/nifty50";
const NIFTY50_REST_URL =
  process.env.NEXT_PUBLIC_NIFTY50_REST_URL ||
  NIFTY50_WS_URL.replace(/^ws/, "http").replace(/\/ws\/nifty50$/, "/nifty50-candles");

interface ScalpingWatchdogSectionProps {
  disabled?: boolean;
  isMobile?: boolean;
}

// Decimal input that keeps a local string while typing — a raw
// type="number" + `Number(v) || default` field snaps "0" to the default and
// makes values like 0.2 or 0.4 unreachable by typing.
function AtrMultiplierField({ value, min, max, fallback, disabled, onChange }: {
  value: number;
  min: number;
  max: number;
  fallback: number;
  disabled?: boolean;
  onChange: (v: number) => void;
}) {
  const [local, setLocal] = useState(String(value));
  const [prev, setPrev] = useState(value);
  if (value !== prev) {
    setPrev(value);
    setLocal(String(value));
  }
  return (
    <input
      type="text"
      inputMode="decimal"
      value={local}
      disabled={disabled}
      onChange={(e) => {
        const cleaned = e.target.value.replace(/[^\d.]/g, "").replace(/(\..*)\./g, "$1");
        setLocal(cleaned);
        const n = parseFloat(cleaned);
        if (cleaned !== "" && !cleaned.endsWith(".") && Number.isFinite(n)) {
          onChange(Math.min(max, Math.max(min, n)));
        }
      }}
      onBlur={() => {
        const n = parseFloat(local);
        const c = local === "" || !Number.isFinite(n) ? fallback : Math.min(max, Math.max(min, n));
        setLocal(String(c));
        onChange(c);
      }}
      className="w-12 h-5 px-1 border rounded text-center text-[11px] font-bold focus:outline-none align-middle"
      style={{
        background: "var(--theme-popup-field-bg)",
        color: "var(--theme-popup-text)",
        borderColor: "var(--theme-popup-field-border)",
      }}
    />
  );
}

interface SymbolCandleState {
  prevCandle: {
    open: number;
    close: number;
    height: number;
    isGreen: boolean;
  } | null;
  liveCandle: {
    open: number;
    ltp: number;
    change: number;
  } | null;
  lastCandleMinute?: string;
}

export default function ScalpingWatchdogSection({
  disabled = false,
  isMobile = false,
}: ScalpingWatchdogSectionProps) {
  const { settings: scalpSettings, updateSettings: updateScalpSettings } = useSharedWatchdogSettings();
  const scalpingEnabled = scalpSettings.scalpingEnabled;
  const scalpingTargetPoints = scalpSettings.scalpingTargetPoints;
  const scalpingTargetBuffer = scalpSettings.scalpingTargetBuffer;
  const scalpingSymbols = scalpSettings.scalpingSymbols;
  const liveReversalEnabled = scalpSettings.liveReversalEnabled;
  const trendScalpEnabled = scalpSettings.trendScalpEnabled;
  const scalpingPremiumConfirmPct = scalpSettings.scalpingPremiumConfirmPct;
  const scalpingMinTargetHoldSec = scalpSettings.scalpingMinTargetHoldSec;
  const trendScalpHoldSec = scalpSettings.trendScalpHoldSec;
  const liveReversalMinHealthyBody = scalpSettings.liveReversalMinHealthyBody;
  const liveReversalSlPoints = scalpSettings.liveReversalSlPoints;
  const liveReversalSlHoldSec = scalpSettings.liveReversalSlHoldSec;
  const liveReversalRoomMin = scalpSettings.liveReversalRoomMin;
  const liveReversalRoomPts = scalpSettings.liveReversalRoomPts;
  const pivotZoneWidthAtr = scalpSettings.pivotZoneWidthAtr;
  const pivotZoneRoomAtr = scalpSettings.pivotZoneRoomAtr;
  const scalpMacdFilter = scalpSettings.scalpMacdFilter;
  const trendScalpMinHealthyBody = scalpSettings.trendScalpMinHealthyBody;
  const trendScalpSlPoints = scalpSettings.trendScalpSlPoints;
  const trendScalpSlHoldSec = scalpSettings.trendScalpSlHoldSec;
  const trendJumpEnabled = scalpSettings.trendJumpEnabled;
  const trendJumpMinHealthyBody = scalpSettings.trendJumpMinHealthyBody;
  const trendJumpSlPoints = scalpSettings.trendJumpSlPoints;
  const trendJumpSlHoldSec = scalpSettings.trendJumpSlHoldSec;
  const trendJumpLiqEnabled = scalpSettings.trendJumpLiqEnabled;
  const trendJumpLiqBufUp = scalpSettings.trendJumpLiqBufUp;
  const trendJumpLiqBufDown = scalpSettings.trendJumpLiqBufDown;
  const trendJumpLiqRejExit = scalpSettings.trendJumpLiqRejExit;
  const sumeshEnabled = scalpSettings.sumeshEnabled;
  const sumeshMinBody = scalpSettings.sumeshMinBody;
  const sumeshMinBody2 = scalpSettings.sumeshMinBody2;
  const sumeshTriggerPts = scalpSettings.sumeshTriggerPts;
  const sumeshSlPoints = scalpSettings.sumeshSlPoints;
  const sumeshSlHoldSec = scalpSettings.sumeshSlHoldSec;
  const sumeshLiqEnabled = scalpSettings.sumeshLiqEnabled;
  const sumeshLiqBufUp = scalpSettings.sumeshLiqBufUp;
  const sumeshLiqBufDown = scalpSettings.sumeshLiqBufDown;
  const sumeshLiqRejExit = scalpSettings.sumeshLiqRejExit;
  const sureshEnabled = scalpSettings.sureshEnabled;
  const sureshMinBody = scalpSettings.sureshMinBody;
  const sureshTriggerPts = scalpSettings.sureshTriggerPts;
  const sureshHoldSec = scalpSettings.sureshHoldSec;
  const sureshMaxSec = scalpSettings.sureshMaxSec;
  const sureshSlPoints = scalpSettings.sureshSlPoints;
  const sureshSlHoldSec = scalpSettings.sureshSlHoldSec;
  const labheshEnabled = scalpSettings.labheshEnabled;
  const labheshLookback = scalpSettings.labheshLookback;
  const labheshBreakPts = scalpSettings.labheshBreakPts;
  const labheshSustainSec = scalpSettings.labheshSustainSec;
  const labheshSlPoints = scalpSettings.labheshSlPoints;
  const labheshSlHoldSec = scalpSettings.labheshSlHoldSec;
  const labheshLiqEnabled = scalpSettings.labheshLiqEnabled;
  const labheshLiqBufUp = scalpSettings.labheshLiqBufUp;
  const labheshLiqBufDown = scalpSettings.labheshLiqBufDown;
  const labheshLiqRejExit = scalpSettings.labheshLiqRejExit;
  const burstEnabled = scalpSettings.burstEnabled;
  const burstMinBody = scalpSettings.burstMinBody;
  const burstRatePts = scalpSettings.burstRatePts;
  const burstRateSec = scalpSettings.burstRateSec;
  const burstNextPts = scalpSettings.burstNextPts;
  const burstSlPoints = scalpSettings.burstSlPoints;
  const burstSlHoldSec = scalpSettings.burstSlHoldSec;

  const onToggleScalping = (val: boolean) => updateScalpSettings({ scalpingEnabled: val });
  const onChangeTargetPoints = (val: number) => updateScalpSettings({ scalpingTargetPoints: val });
  const onChangeTargetBuffer = (val: number) => updateScalpSettings({ scalpingTargetBuffer: val });
  const onToggleLiveReversal = (val: boolean) => updateScalpSettings({ liveReversalEnabled: val });
  const onToggleTrendScalp = (val: boolean) => updateScalpSettings({ trendScalpEnabled: val });
  const onChangePremiumConfirmPct = (val: number) => updateScalpSettings({ scalpingPremiumConfirmPct: val });
  const onChangeMinTargetHoldSec = (val: number) => updateScalpSettings({ scalpingMinTargetHoldSec: val });
  const onChangeTrendHoldSec = (val: number) => updateScalpSettings({ trendScalpHoldSec: val });
  const onChangeLiveMinHealthyBody = (val: number) => updateScalpSettings({ liveReversalMinHealthyBody: val });
  const onChangeLiveSlPoints = (val: number) => updateScalpSettings({ liveReversalSlPoints: val });
  const onChangeLiveSlHoldSec = (val: number) => updateScalpSettings({ liveReversalSlHoldSec: val });
  const onChangeLiveRoomMin = (val: number) => updateScalpSettings({ liveReversalRoomMin: val });
  const onChangeLiveRoomPts = (val: number) => updateScalpSettings({ liveReversalRoomPts: val });
  const onChangePivotZoneWidthAtr = (val: number) => updateScalpSettings({ pivotZoneWidthAtr: val });
  const onChangePivotZoneRoomAtr = (val: number) => updateScalpSettings({ pivotZoneRoomAtr: val });
  const onToggleMacdFilter = (val: boolean) => updateScalpSettings({ scalpMacdFilter: val });
  const onChangeTrendMinHealthyBody = (val: number) => updateScalpSettings({ trendScalpMinHealthyBody: val });
  const onChangeTrendSlPoints = (val: number) => updateScalpSettings({ trendScalpSlPoints: val });
  const onChangeTrendSlHoldSec = (val: number) => updateScalpSettings({ trendScalpSlHoldSec: val });
  const onToggleTrendJump = (val: boolean) => updateScalpSettings({ trendJumpEnabled: val });
  const onChangeJumpMinHealthyBody = (val: number) => updateScalpSettings({ trendJumpMinHealthyBody: val });
  const onChangeJumpSlPoints = (val: number) => updateScalpSettings({ trendJumpSlPoints: val });
  const onChangeJumpSlHoldSec = (val: number) => updateScalpSettings({ trendJumpSlHoldSec: val });
  const onChangeTrendJumpLiqEnabled = (val: boolean) => updateScalpSettings({ trendJumpLiqEnabled: val });
  const onChangeTrendJumpLiqBufUp = (val: number) => updateScalpSettings({ trendJumpLiqBufUp: val });
  const onChangeTrendJumpLiqBufDown = (val: number) => updateScalpSettings({ trendJumpLiqBufDown: val });
  const onChangeTrendJumpLiqRejExit = (val: number) => updateScalpSettings({ trendJumpLiqRejExit: val });
  const onToggleSumesh = (val: boolean) => updateScalpSettings({ sumeshEnabled: val });
  const onChangeSumeshMinBody = (val: number) => updateScalpSettings({ sumeshMinBody: val });
  const onChangeSumeshMinBody2 = (val: number) => updateScalpSettings({ sumeshMinBody2: val });
  const onChangeSumeshTriggerPts = (val: number) => updateScalpSettings({ sumeshTriggerPts: val });
  const onChangeSumeshSlPoints = (val: number) => updateScalpSettings({ sumeshSlPoints: val });
  const onChangeSumeshSlHoldSec = (val: number) => updateScalpSettings({ sumeshSlHoldSec: val });
  const onChangeSumeshLiqEnabled = (val: boolean) => updateScalpSettings({ sumeshLiqEnabled: val });
  const onChangeSumeshLiqBufUp = (val: number) => updateScalpSettings({ sumeshLiqBufUp: val });
  const onChangeSumeshLiqBufDown = (val: number) => updateScalpSettings({ sumeshLiqBufDown: val });
  const onChangeSumeshLiqRejExit = (val: number) => updateScalpSettings({ sumeshLiqRejExit: val });
  const onToggleSuresh = (val: boolean) => updateScalpSettings({ sureshEnabled: val });
  const onChangeSureshMinBody = (val: number) => updateScalpSettings({ sureshMinBody: val });
  const onChangeSureshTriggerPts = (val: number) => updateScalpSettings({ sureshTriggerPts: val });
  const onChangeSureshHoldSec = (val: number) => updateScalpSettings({ sureshHoldSec: val });
  const onChangeSureshMaxSec = (val: number) => updateScalpSettings({ sureshMaxSec: val });
  const onChangeSureshSlPoints = (val: number) => updateScalpSettings({ sureshSlPoints: val });
  const onChangeSureshSlHoldSec = (val: number) => updateScalpSettings({ sureshSlHoldSec: val });
  const onToggleLabhesh = (val: boolean) => updateScalpSettings({ labheshEnabled: val });
  const onChangeLabheshLookback = (val: number) => updateScalpSettings({ labheshLookback: val });
  const onChangeLabheshBreakPts = (val: number) => updateScalpSettings({ labheshBreakPts: val });
  const onChangeLabheshSustainSec = (val: number) => updateScalpSettings({ labheshSustainSec: val });
  const onChangeLabheshSlPoints = (val: number) => updateScalpSettings({ labheshSlPoints: val });
  const onChangeLabheshSlHoldSec = (val: number) => updateScalpSettings({ labheshSlHoldSec: val });
  const onChangeLabheshLiqEnabled = (val: boolean) => updateScalpSettings({ labheshLiqEnabled: val });
  const onChangeLabheshLiqBufUp = (val: number) => updateScalpSettings({ labheshLiqBufUp: val });
  const onChangeLabheshLiqBufDown = (val: number) => updateScalpSettings({ labheshLiqBufDown: val });
  const onChangeLabheshLiqRejExit = (val: number) => updateScalpSettings({ labheshLiqRejExit: val });
  const onToggleBurst = (val: boolean) => updateScalpSettings({ burstEnabled: val });
  const onChangeBurstMinBody = (val: number) => updateScalpSettings({ burstMinBody: val });
  const onChangeBurstRatePts = (val: number) => updateScalpSettings({ burstRatePts: val });
  const onChangeBurstRateSec = (val: number) => updateScalpSettings({ burstRateSec: val });
  const onChangeBurstNextPts = (val: number) => updateScalpSettings({ burstNextPts: val });
  const onChangeBurstSlPoints = (val: number) => updateScalpSettings({ burstSlPoints: val });
  const onChangeBurstSlHoldSec = (val: number) => updateScalpSettings({ burstSlHoldSec: val });
  const onToggleSymbol = (symbol: string, enabled: boolean) => {
    updateScalpSettings({
      scalpingSymbols: { ...scalpingSymbols, [symbol]: enabled },
    });
  };
  const { waitingTrades, activeTrades } = useTradeStore();
  // Same eligibility as the engine: waiting trades + active trades not in position
  const scalpTrades = useMemo(
    () => [
      ...waitingTrades.map((t) => ({ symbol: t.symbol, label: "WAITING" as const })),
      ...activeTrades
        .filter((t) => t.status === "ACTIVE" && !waitingTrades.some((w) => w.symbol === t.symbol))
        .map((t) => ({ symbol: t.symbol, label: t.inPosition ? ("IN POSITION" as const) : ("ACTIVE" as const) })),
    ],
    [waitingTrades, activeTrades],
  );
  const scalpSymbolsKey = scalpTrades.map((t) => t.symbol).join(",");

  // Nifty 50 candle state
  const [niftyPrevCandle, setNiftyPrevCandle] = useState<{
    time: string;
    open: number;
    close: number;
    height: number;
    isGreen: boolean;
  } | null>(null);

  const [niftyLiveCandle, setNiftyLiveCandle] = useState<{
    time: string;
    open: number;
    ltp: number;
    change: number;
    elapsedSeconds: number;
  } | null>(null);

  // Per-symbol candle tracker: previous candle (open, close, height) & live candle (open, ltp, change)
  const [symbolCandles, setSymbolCandles] = useState<Record<string, SymbolCandleState>>({});
  const symbolCandlesRef = useRef<Record<string, SymbolCandleState>>({});
  symbolCandlesRef.current = symbolCandles;

  const currentNiftyMinuteRef = useRef<string>("");

  // ── 1. NIFTY 50 Live Sync (REST Snapshot + Live WebSocket) ──
  useEffect(() => {
    let ws: WebSocket | null = null;
    let disposed = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    // Fetch initial REST snapshot
    fetch(NIFTY50_REST_URL)
      .then((r) => r.json())
      .then((d) => {
        if (disposed) return;
        const completed: CandleData[] = (d.completedCandles || []).filter(isValidCandle);
        const current: CandleData | null = d.currentCandle && isValidCandle(d.currentCandle) ? d.currentCandle : null;

        if (completed.length > 0) {
          const lastCompleted = completed[completed.length - 1];
          const height = Math.abs(lastCompleted.close - lastCompleted.open);
          setNiftyPrevCandle({
            time: String(lastCompleted.time),
            open: lastCompleted.open,
            close: lastCompleted.close,
            height: Number(height.toFixed(2)),
            isGreen: lastCompleted.close >= lastCompleted.open,
          });
        }

        if (current) {
          const open = current.open;
          const ltp = current.close;
          const change = ltp - open;
          const candleTimeStr = String(current.time);
          currentNiftyMinuteRef.current = candleTimeStr;

          // Estimate elapsed seconds into candle
          const now = new Date();
          const elapsedSeconds = now.getSeconds();

          setNiftyLiveCandle({
            time: candleTimeStr,
            open,
            ltp,
            change: Number(change.toFixed(2)),
            elapsedSeconds,
          });
        }
      })
      .catch(() => {});

    // WebSocket connection for real-time live Nifty 50 updates
    function connectWs() {
      if (disposed) return;
      try {
        ws = new WebSocket(NIFTY50_WS_URL);

        ws.onmessage = (event) => {
          if (disposed) return;
          try {
            const msg = JSON.parse(event.data);
            if (msg.type === "snapshot" || msg.type === "update") {
              const completed: CandleData[] = (msg.completedCandles || []).filter(isValidCandle);
              const current: CandleData | null = msg.currentCandle && isValidCandle(msg.currentCandle) ? msg.currentCandle : null;

              if (completed.length > 0) {
                const lastCompleted = completed[completed.length - 1];
                const height = Math.abs(lastCompleted.close - lastCompleted.open);
                setNiftyPrevCandle({
                  time: String(lastCompleted.time),
                  open: lastCompleted.open,
                  close: lastCompleted.close,
                  height: Number(height.toFixed(2)),
                  isGreen: lastCompleted.close >= lastCompleted.open,
                });
              }

              if (current) {
                const open = current.open;
                const ltp = current.close;
                const change = ltp - open;
                const candleTimeStr = String(current.time);
                const prevMinute = currentNiftyMinuteRef.current;

                const now = new Date();
                const elapsedSeconds = now.getSeconds();

                setNiftyLiveCandle({
                  time: candleTimeStr,
                  open,
                  ltp,
                  change: Number(change.toFixed(2)),
                  elapsedSeconds,
                });

                // Candle rollover detected!
                if (prevMinute && candleTimeStr !== prevMinute) {
                  currentNiftyMinuteRef.current = candleTimeStr;
                  handleCandleMinuteRollover(candleTimeStr);
                } else if (!prevMinute) {
                  currentNiftyMinuteRef.current = candleTimeStr;
                }
              }
            }
          } catch {}
        };

        ws.onerror = () => {};
        ws.onclose = () => {
          if (!disposed) {
            setTimeout(connectWs, 3000);
          }
        };
      } catch {}
    }

    connectWs();

    // Secondary timer to tick elapsed seconds every second smoothly
    timer = setInterval(() => {
      setNiftyLiveCandle((prev) => {
        if (!prev) return prev;
        const now = new Date();
        return { ...prev, elapsedSeconds: now.getSeconds() };
      });
    }, 1000);

    return () => {
      disposed = true;
      if (ws) ws.close();
      if (timer) clearInterval(timer);
    };
  }, []);

  // ── 2. Candle Minute Rollover for Tracked Symbols ──
  const handleCandleMinuteRollover = (newMinuteTime: string) => {
    setSymbolCandles((prev) => {
      const next: Record<string, SymbolCandleState> = { ...prev };
      for (const [sym, state] of Object.entries(prev)) {
        if (state.liveCandle) {
          const prevOpen = state.liveCandle.open;
          const prevClose = state.liveCandle.ltp;
          const height = Math.abs(prevClose - prevOpen);
          next[sym] = {
            prevCandle: {
              open: prevOpen,
              close: prevClose,
              height: Number(height.toFixed(2)),
              isGreen: prevClose >= prevOpen,
            },
            liveCandle: {
              open: prevClose,
              ltp: prevClose,
              change: 0,
            },
            lastCandleMinute: newMinuteTime,
          };
        }
      }
      return next;
    });
  };

  // ── 3. Symbol Live Price Polling & Candle Tracking ──
  useEffect(() => {
    if (!scalpSymbolsKey) return;

    let disposed = false;
    const symbols = scalpSymbolsKey.split(",");

    const pollPrices = async () => {
      if (disposed) return;
      try {
        const prices = await getPrices(symbols);
        if (!Array.isArray(prices) || disposed) return;

        setSymbolCandles((prev) => {
          const next = { ...prev };

          for (const p of prices) {
            if (!p?.symbol || !Number.isFinite(Number(p.ltp))) continue;
            const ltp = Number(p.ltp);
            const sym = p.symbol;
            const cur = next[sym];

            if (!cur || !cur.liveCandle) {
              // First time seeing this symbol: initialize with current ltp
              next[sym] = {
                prevCandle: cur?.prevCandle ?? null,
                liveCandle: {
                  open: ltp,
                  ltp,
                  change: 0,
                },
                lastCandleMinute: currentNiftyMinuteRef.current,
              };
            } else {
              // Update live LTP and point change vs open
              const open = cur.liveCandle.open;
              const change = Number((ltp - open).toFixed(2));
              next[sym] = {
                ...cur,
                liveCandle: {
                  open,
                  ltp,
                  change,
                },
              };
            }
          }

          return next;
        });
      } catch {}
    };

    pollPrices();
    const interval = setInterval(pollPrices, 1000);

    return () => {
      disposed = true;
      clearInterval(interval);
    };
  }, [scalpSymbolsKey]);

  // Clean up removed trades from state
  useEffect(() => {
    const activeWaiting = new Set(scalpSymbolsKey ? scalpSymbolsKey.split(",") : []);
    setSymbolCandles((prev) => {
      let changed = false;
      const next: Record<string, SymbolCandleState> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (activeWaiting.has(k)) {
          next[k] = v;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [scalpSymbolsKey]);

  return (
    <div className="flex flex-col gap-3">
      {/* ── Section Header ── */}
      <div className="flex items-baseline justify-between gap-2 mt-4 mb-1">
        <div className="flex items-baseline gap-2">
          <span className="text-xs font-bold uppercase tracking-wider" style={{ color: "var(--theme-popup-text)" }}>
            Scalping Watchdog
          </span>
          <span className="text-[11px]" style={{ color: "var(--theme-popup-label)" }}>
            Option scalping strategies on live feeds
          </span>
        </div>

        {/* Master Scalping Toggle */}
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <span className="text-xs font-semibold" style={{ color: scalpingEnabled ? "var(--theme-toggle-on, var(--theme-popup-border))" : "var(--theme-popup-label)" }}>
            {scalpingEnabled ? "Active" : "Disabled"}
          </span>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onToggleScalping(!scalpingEnabled)}
            className="w-10 h-5 rounded-full p-0.5 transition-colors relative"
            style={{
              background: scalpingEnabled
                ? "var(--theme-toggle-on, var(--theme-popup-border))"
                : "var(--theme-toggle-off, var(--theme-popup-field-border))",
              cursor: disabled ? "not-allowed" : "pointer",
              opacity: disabled ? 0.5 : 1,
            }}
          >
            <div
              className="w-4 h-4 rounded-full bg-white transition-transform"
              style={{
                transform: scalpingEnabled ? "translateX(20px)" : "translateX(0px)",
              }}
            />
          </button>
        </label>
      </div>

      {scalpingEnabled && (
      <>
      {/* ── Shared Scalp Settings — apply to every strategy below ── */}
      <div
        className="p-2.5 rounded-lg border flex flex-wrap items-center justify-between gap-3"
        style={{
          background: "var(--theme-popup-field-bg)",
          borderColor: "var(--theme-popup-field-border)",
        }}
      >
        <span className="text-[10px] font-bold uppercase tracking-wider" style={{ color: "var(--theme-popup-label)" }}>
          Shared
        </span>
        <div className="flex flex-wrap items-center gap-4">
          {/* Min Target */}
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
              Min Tgt:
            </span>
            <div className="flex items-center gap-1">
              <input
                type="number"
                min={1}
                max={999}
                value={scalpingTargetPoints}
                disabled={disabled || !scalpingEnabled}
                onChange={(e) => onChangeTargetPoints(Math.max(1, Number(e.target.value) || 6))}
                className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                style={{
                  background: "var(--theme-popup-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                pts
              </span>
            </div>
          </div>

          {/* Target Buffer */}
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
              Buffer:
            </span>
            <div className="flex items-center gap-1">
              <input
                type="number"
                min={0}
                max={999}
                value={scalpingTargetBuffer}
                disabled={disabled || !scalpingEnabled}
                onChange={(e) => onChangeTargetBuffer(Math.max(0, Number(e.target.value) || 0))}
                className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                style={{
                  background: "var(--theme-popup-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                pts
              </span>
            </div>
          </div>

          {/* Min Target Trigger Hold */}
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
              MinTgt Trigger Hold For:
            </span>
            <div className="flex items-center gap-1">
              <input
                type="number"
                min={1}
                max={600}
                value={scalpingMinTargetHoldSec}
                disabled={disabled || !scalpingEnabled}
                onChange={(e) => onChangeMinTargetHoldSec(Math.max(1, Number(e.target.value) || 10))}
                className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                style={{
                  background: "var(--theme-popup-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                sec
              </span>
            </div>
          </div>

          {/* separator */}
          <span className="text-xs" style={{ color: "var(--theme-popup-label)" }}>|</span>

          {/* Premium Confirm % */}
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
              Premium +:
            </span>
            <div className="flex items-center gap-1">
              <input
                type="number"
                min={0}
                max={100}
                value={scalpingPremiumConfirmPct}
                disabled={disabled || !scalpingEnabled}
                onChange={(e) => onChangePremiumConfirmPct(Math.max(0, Number(e.target.value) || 5))}
                className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                style={{
                  background: "var(--theme-popup-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                %
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* ── Strategy: Live Reversal ── */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-400">
            Live Reversal
          </span>
          <span className="text-[10px]" style={{ color: "var(--theme-popup-label)" }}>
            Previous-candle reversal on NIFTY 50 1-min feed
          </span>
        </div>
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <span className="text-[10px] font-semibold" style={{ color: liveReversalEnabled ? "#10b981" : "var(--theme-popup-label)" }}>
            {liveReversalEnabled ? "On" : "Off"}
          </span>
          <button
            type="button"
            disabled={disabled || !scalpingEnabled}
            onClick={() => onToggleLiveReversal(!liveReversalEnabled)}
            className="w-8 h-4 rounded-full p-0.5 transition-colors relative"
            style={{
              background: liveReversalEnabled
                ? "var(--theme-toggle-on, #10b981)"
                : "var(--theme-toggle-off, var(--theme-popup-field-border))",
              cursor: disabled || !scalpingEnabled ? "not-allowed" : "pointer",
              opacity: disabled || !scalpingEnabled ? 0.5 : 1,
            }}
          >
            <div
              className="w-3 h-3 rounded-full bg-white transition-transform"
              style={{
                transform: liveReversalEnabled ? "translateX(16px)" : "translateX(0px)",
              }}
            />
          </button>
        </label>
      </div>

      <div
        className="flex flex-col gap-3 pl-3 border-l-2"
        style={{ borderColor: "rgba(16,185,129,0.25)", display: liveReversalEnabled ? undefined : "none" }}
      >
      {/* ── Scalping Parameters Card ── */}
      <div
        className="p-3 rounded-lg border space-y-3"
        style={{
          background: "var(--theme-popup-bg)",
          borderColor: "var(--theme-popup-field-border)",
        }}
      >
        <div className="flex flex-wrap items-center gap-4">
          {/* Min Healthy Body — Live Reversal */}
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
              Base Candle Body:
            </span>
            <div className="flex items-center gap-1">
              <input
                type="number"
                min={1}
                max={999}
                value={liveReversalMinHealthyBody}
                disabled={disabled || !scalpingEnabled || !liveReversalEnabled}
                onChange={(e) => onChangeLiveMinHealthyBody(Math.max(1, Number(e.target.value) || 10))}
                className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                Nifty pts
              </span>
            </div>
          </div>

          <div className="flex items-center gap-4 rounded-md border px-3 py-1.5" style={{ borderColor: "var(--theme-popup-border)", background: "var(--theme-popup-field-bg)" }}>
          {/* Scalp SL — Live Reversal */}
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
              SL:
            </span>
            <div className="flex items-center gap-1">
              <input
                type="number"
                min={0}
                max={999}
                value={liveReversalSlPoints}
                disabled={disabled || !scalpingEnabled || !liveReversalEnabled}
                onChange={(e) => onChangeLiveSlPoints(Math.max(0, Number(e.target.value) || 0))}
                className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                pts
              </span>
            </div>
          </div>

          {/* Scalp SL Hold — Live Reversal */}
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
              SL Trigger Hold For:
            </span>
            <div className="flex items-center gap-1">
              <input
                type="number"
                min={1}
                max={60}
                value={liveReversalSlHoldSec}
                disabled={disabled || !scalpingEnabled || !liveReversalEnabled}
                onChange={(e) => onChangeLiveSlHoldSec(Math.max(1, Math.round(Number(e.target.value) || 80)))}
                className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                sec
              </span>
            </div>
          </div>
          </div>
        </div>

        <div className="text-[11px] space-y-1" style={{ color: "var(--theme-popup-label)" }}>
          <div>
            Watches live NIFTY 50 1-min candles for reversals after candles with body &ge; {liveReversalMinHealthyBody} pts. Three trigger paths &mdash; any one fires:
          </div>
          <div>
            &bull; <span className="font-semibold text-emerald-400">A) Same-candle reversal:</span> live candle crosses the base candle&apos;s open (previous opposite candle), then either <span className="font-semibold text-emerald-400">First 5–20s (2&times; Burst)</span> reaching double the base candle&apos;s height, or <span className="font-semibold text-emerald-400">20s–30s Watching (+50% Sustained)</span> holding at or above +50% extra height through the whole window.
          </div>
          <div>
            &bull; <span className="font-semibold text-emerald-400">B) Engulfing reversal:</span> red base candle &rarr; small middle candle (reversal signal) &rarr; the live engulfing candle reaches body &ge; 1.25&times; base body and covers the base open within its first 30s, then sustains that height for {trendScalpHoldSec}s &rarr; BUY CE mid-candle (premium must confirm; armed till candle end). Mirrored for PE.
          </div>
          <div>
            &bull; <span className="font-semibold text-emerald-400">C) Engulfing reversal extended:</span> same as B, but with 2&ndash;5 small middle candles between base and engulfing candle. Each middle body &lt; {liveReversalMinHealthyBody} pts or &le; 60% of base body, and must stay below the red base open (wicks allowed). Mirrored for PE (stay above green base open).
          </div>
          <div>
            &bull; <span className="font-semibold text-emerald-400">Common gate:</span> a real dip must exist to reverse from &mdash; CE paths fire only if the lowest low of the last{" "}
            <input
              type="number"
              min={1}
              max={240}
              value={liveReversalRoomMin}
              disabled={disabled || !scalpingEnabled || !liveReversalEnabled}
              onChange={(e) => onChangeLiveRoomMin(Math.max(1, Math.round(Number(e.target.value) || 30)))}
              className="w-12 h-6 px-1 border rounded text-center text-xs font-semibold focus:outline-none align-middle"
              style={{
                background: "var(--theme-popup-field-bg)",
                color: "var(--theme-popup-text)",
                borderColor: "var(--theme-popup-field-border)",
              }}
            />{" "}
            min is &ge;{" "}
            <input
              type="number"
              min={0}
              max={999}
              value={liveReversalRoomPts}
              disabled={disabled || !scalpingEnabled || !liveReversalEnabled}
              onChange={(e) => onChangeLiveRoomPts(Math.max(0, Number(e.target.value) || 0))}
              className="w-14 h-6 px-1 border rounded text-center text-xs font-semibold focus:outline-none align-middle"
              style={{
                background: "var(--theme-popup-field-bg)",
                color: "var(--theme-popup-text)",
                borderColor: "var(--theme-popup-field-border)",
              }}
            />{" "}
            pts below live NIFTY; PE mirrored (window&apos;s high &ge; same pts above live).
          </div>
          <div>
            &bull; <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>Verification:</span> Option premium must be +{scalpingPremiumConfirmPct}% above its price at the previous candle&apos;s close, plus a 2-tick backtrack on live option LTP. Min Target (live LTP): arms at <span className="font-bold text-emerald-400">+{scalpingTargetPoints + scalpingTargetBuffer} pts</span>, exits if it holds at/below <span className="font-bold text-emerald-400">+{scalpingTargetPoints} pts</span> for {scalpingMinTargetHoldSec}s. SL: exits if LTP holds &le; <span className="font-bold text-rose-400">&minus;{liveReversalSlPoints} pts</span> for {liveReversalSlHoldSec}s straight.
          </div>
        </div>
      </div>
      </div>
      {/* ── Strategy: Burst Entry ── */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-violet-400">
            Burst Entry
          </span>
          <span className="text-[10px]" style={{ color: "var(--theme-popup-label)" }}>
            1-min velocity entry on NIFTY 50
          </span>
        </div>
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <span className="text-[10px] font-semibold" style={{ color: burstEnabled ? "#a78bfa" : "var(--theme-popup-label)" }}>
            {burstEnabled ? "On" : "Off"}
          </span>
          <button
            type="button"
            disabled={disabled || !scalpingEnabled}
            onClick={() => onToggleBurst(!burstEnabled)}
            className="w-8 h-4 rounded-full p-0.5 transition-colors relative"
            style={{
              background: burstEnabled
                ? "#a78bfa"
                : "var(--theme-toggle-off, var(--theme-popup-field-border))",
              cursor: disabled || !scalpingEnabled ? "not-allowed" : "pointer",
              opacity: disabled || !scalpingEnabled ? 0.5 : 1,
            }}
          >
            <div
              className="w-3 h-3 rounded-full bg-white transition-transform"
              style={{
                transform: burstEnabled ? "translateX(16px)" : "translateX(0px)",
              }}
            />
          </button>
        </label>
      </div>

      <div
        className="flex flex-col gap-3 pl-3 border-l-2"
        style={{ borderColor: "rgba(139,92,246,0.35)", display: burstEnabled ? undefined : "none" }}
      >
        <div
          className="p-3 rounded-lg border space-y-3"
          style={{
            background: "var(--theme-popup-bg)",
            borderColor: "var(--theme-popup-field-border)",
          }}
        >
          <div className="flex flex-wrap items-center gap-4">
            {/* Candle Body — Burst */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                Candle Body:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={1}
                  max={999}
                  value={burstMinBody}
                  disabled={disabled || !scalpingEnabled || !burstEnabled}
                  onChange={(e) => onChangeBurstMinBody(Math.max(1, Number(e.target.value) || 10))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  pts
                </span>
              </div>
            </div>

            {/* Growth Rate — Burst */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                Rate:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={0.1}
                  step={0.1}
                  value={burstRatePts}
                  disabled={disabled || !scalpingEnabled || !burstEnabled}
                  onChange={(e) => onChangeBurstRatePts(Math.max(0.1, Number(e.target.value) || 1.5))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  pts per
                </span>
                <input
                  type="number"
                  min={1}
                  max={60}
                  value={burstRateSec}
                  disabled={disabled || !scalpingEnabled || !burstEnabled}
                  onChange={(e) => onChangeBurstRateSec(Math.max(1, Math.round(Number(e.target.value) || 1)))}
                  className="w-14 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  sec
                </span>
              </div>
            </div>

            {/* Then +pts — Burst */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                Then +:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={0}
                  max={999}
                  value={burstNextPts}
                  disabled={disabled || !scalpingEnabled || !burstEnabled}
                  onChange={(e) => onChangeBurstNextPts(Math.max(0, Number(e.target.value) || 5))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  pts
                </span>
              </div>
            </div>

            <div className="flex items-center gap-4 rounded-md border px-3 py-1.5" style={{ borderColor: "var(--theme-popup-border)", background: "var(--theme-popup-field-bg)" }}>
            {/* Scalp SL — Burst */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                SL:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={0}
                  max={999}
                  value={burstSlPoints}
                  disabled={disabled || !scalpingEnabled || !burstEnabled}
                  onChange={(e) => onChangeBurstSlPoints(Math.max(0, Number(e.target.value) || 0))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  pts
                </span>
              </div>
            </div>

            {/* SL hold — Burst */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                SL Hold:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={1}
                  max={600}
                  value={burstSlHoldSec}
                  disabled={disabled || !scalpingEnabled || !burstEnabled}
                  onChange={(e) => onChangeBurstSlHoldSec(Math.max(1, Math.round(Number(e.target.value) || 80)))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  sec
                </span>
              </div>
            </div>
            </div>
          </div>

          <div className="text-[11px] space-y-1.5" style={{ color: "var(--theme-popup-label)" }}>
            <div>
              &bull; <span className="font-semibold text-violet-400">Setup:</span> on NIFTY 50 <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>1-min</span> candles — any stretch inside the live candle where the price gains <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>{burstMinBody}+ pts</span> within ~{(burstMinBody * burstRateSec / burstRatePts).toFixed(0)}s (≥ <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>{burstRatePts} pts per {burstRateSec}s</span>) counts — measured from any point of its life.
            </div>
            <div>
              &bull; <span className="font-semibold text-violet-400">Trigger:</span> the next <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>+{burstNextPts} pts</span> must then arrive at that same pace or faster — but never needs to beat 1 pt/sec → BUY in the candle&apos;s direction. Green burst → CE; red burst → PE. Fires once per 1-min candle.
            </div>
            <div>
              &bull; <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>Verification:</span> Option premium must be +{scalpingPremiumConfirmPct}% above its price when the burst qualified. Same Min Tgt + Buffer exit as Live Reversal (exit fires after a {scalpingMinTargetHoldSec}s hold below the floor). SL: exits if LTP stays at or below <span className="font-bold text-rose-400">&minus;{burstSlPoints} pts</span> for {burstSlHoldSec} seconds straight.
            </div>
          </div>
        </div>
      </div>
      {/* ── Strategy: Trend Jumping ── */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-orange-500">
            Trend Jumping
          </span>
          <span className="text-[10px]" style={{ color: "var(--theme-popup-label)" }}>
            3-candle momentum breakout on NIFTY 50 1-min feed
          </span>
        </div>
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <span className="text-[10px] font-semibold" style={{ color: trendJumpEnabled ? "#f97316" : "var(--theme-popup-label)" }}>
            {trendJumpEnabled ? "On" : "Off"}
          </span>
          <button
            type="button"
            disabled={disabled || !scalpingEnabled}
            onClick={() => onToggleTrendJump(!trendJumpEnabled)}
            className="w-8 h-4 rounded-full p-0.5 transition-colors relative"
            style={{
              background: trendJumpEnabled
                ? "#f97316"
                : "var(--theme-toggle-off, var(--theme-popup-field-border))",
              cursor: disabled || !scalpingEnabled ? "not-allowed" : "pointer",
              opacity: disabled || !scalpingEnabled ? 0.5 : 1,
            }}
          >
            <div
              className="w-3 h-3 rounded-full bg-white transition-transform"
              style={{
                transform: trendJumpEnabled ? "translateX(16px)" : "translateX(0px)",
              }}
            />
          </button>
        </label>
      </div>

      <div
        className="flex flex-col gap-3 pl-3 border-l-2"
        style={{ borderColor: "rgba(249,115,22,0.35)", display: trendJumpEnabled ? undefined : "none" }}
      >
        <div
          className="p-3 rounded-lg border space-y-3"
          style={{
            background: "var(--theme-popup-bg)",
            borderColor: "var(--theme-popup-field-border)",
          }}
        >
          <div className="flex flex-wrap items-center gap-4">
            {/* Min Healthy Body — Trend Jumping */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                Base Candle Body:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={1}
                  max={999}
                  value={trendJumpMinHealthyBody}
                  disabled={disabled || !scalpingEnabled || !trendJumpEnabled}
                  onChange={(e) => onChangeJumpMinHealthyBody(Math.max(1, Number(e.target.value) || 10))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  Nifty pts
                </span>
              </div>
            </div>

            <div className="flex items-center gap-4 rounded-md border px-3 py-1.5" style={{ borderColor: "var(--theme-popup-border)", background: "var(--theme-popup-field-bg)" }}>
            {/* Scalp SL — Trend Jumping */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                SL:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={0}
                  max={999}
                  value={trendJumpSlPoints}
                  disabled={disabled || !scalpingEnabled || !trendJumpEnabled}
                  onChange={(e) => onChangeJumpSlPoints(Math.max(0, Number(e.target.value) || 0))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  pts
                </span>
              </div>
            </div>

            {/* Scalp SL Hold — Trend Jumping */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                SL Trigger Hold For:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={1}
                  max={60}
                  value={trendJumpSlHoldSec}
                  disabled={disabled || !scalpingEnabled || !trendJumpEnabled}
                  onChange={(e) => onChangeJumpSlHoldSec(Math.max(1, Math.round(Number(e.target.value) || 80)))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  sec
                </span>
              </div>
            </div>
            </div>
            <div className="flex items-center gap-3 rounded-md border px-3 py-1.5" style={{ borderColor: "var(--theme-popup-border)", background: "var(--theme-popup-field-bg)" }}>
            {/* Respect Liquidity — trendJump */}
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={trendJumpLiqEnabled}
                disabled={disabled || !scalpingEnabled || !trendJumpEnabled}
                onChange={(e) => onChangeTrendJumpLiqEnabled(e.target.checked)}
                className="h-3.5 w-3.5 accent-orange-500"
              />
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                Respect Liquidity:
              </span>
            </label>
            <div className="flex items-center gap-1">
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                up
              </span>
              <input
                type="number"
                min={0}
                max={999}
                value={trendJumpLiqBufUp}
                disabled={disabled || !scalpingEnabled || !trendJumpEnabled || !trendJumpLiqEnabled}
                onChange={(e) => onChangeTrendJumpLiqBufUp(Math.max(0, Number(e.target.value) || 0))}
                className="w-14 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />
            </div>
            <div className="flex items-center gap-1">
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                dn
              </span>
              <input
                type="number"
                min={0}
                max={999}
                value={trendJumpLiqBufDown}
                disabled={disabled || !scalpingEnabled || !trendJumpEnabled || !trendJumpLiqEnabled}
                onChange={(e) => onChangeTrendJumpLiqBufDown(Math.max(0, Number(e.target.value) || 0))}
                className="w-14 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                pts
              </span>
            </div>
            </div>
          </div>

          <div className="text-[11px] pt-2 border-t border-white/5 space-y-1" style={{ color: "var(--theme-popup-label)" }}>
            <div>
              Buys the continuation of a clean 3-candle momentum run on real NIFTY candles (EMA15). Rules shown for CE — mirrored for PE.
            </div>
            <div>
              &bull; <span className="font-semibold text-orange-500">Setup (CE):</span> 3 consecutive green candles with strictly rising closes; the last two bodies entirely above EMA15; each candle&apos;s combined wicks &lt; its body; at least one body &ge; {trendJumpMinHealthyBody} pts.
            </div>
            <div>
              &bull; <span className="font-semibold text-orange-500">Trigger:</span> the live candle&apos;s price exceeding the 3-candle high fires BUY CE instantly &mdash; armed only for that one candle. PE mirrors: 3 reds below EMA15 with falling closes, break below the 3-candle low.
            </div>
            <div>
              &bull; <span className="font-semibold text-orange-500">Pivot-zone veto:</span> setups are skipped when the 3-candle extreme sits inside a pivot zone or has less than{" "}
              <AtrMultiplierField
                value={pivotZoneRoomAtr}
                min={0}
                max={3}
                fallback={0.4}
                disabled={disabled || !scalpingEnabled || !trendJumpEnabled}
                onChange={onChangePivotZoneRoomAtr}
              />
              {" "}&times;ATR(14) room to the next zone edge (zones = P/R/S levels &plusmn;{" "}
              <AtrMultiplierField
                value={pivotZoneWidthAtr}
                min={0.05}
                max={2}
                fallback={0.3}
                disabled={disabled || !scalpingEnabled || !trendJumpEnabled}
                onChange={onChangePivotZoneWidthAtr}
              />
              {" "}&times;ATR wide). CE checks resistance above, PE support below; 0 room disables.
            </div>
            <div>
              &bull; <span className="font-semibold text-sky-400">MACD gate:</span>{" "}
              <input
                type="checkbox"
                checked={scalpMacdFilter}
                disabled={disabled || !scalpingEnabled || !trendJumpEnabled}
                onChange={(e) => onToggleMacdFilter(e.target.checked)}
                className="h-3 w-3 accent-sky-500 cursor-pointer align-middle"
              />{" "}
              when on, setups need MACD(12,26,9) agreeing with direction — above signal for CE, below signal for PE — and no repeated crossovers in the last 6 candles on either the MACD lines or EMA5/EMA15 (tangled = sideways = skip).
            </div>
            <div>
              &bull; <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>Verification:</span> Option premium must be +{scalpingPremiumConfirmPct}% above its price at the setup candle&apos;s close. Same Min Tgt + Buffer exit as Live Reversal (exit fires after a {scalpingMinTargetHoldSec}s hold below the floor). SL: exits if LTP stays at or below <span className="font-bold text-rose-400">&minus;{trendJumpSlPoints} pts</span> for {trendJumpSlHoldSec} seconds straight.
            </div>
            {trendJumpLiqEnabled && (<>
            <div>
              &bull; <span className="font-semibold text-orange-500">Respect Liquidity:</span> a trigger landing inside a liquidity swing&apos;s wick zone (min 1 pt) widened by &minus;{trendJumpLiqBufDown}/+{trendJumpLiqBufUp} pts on the trade side holds until price clears the level + buffer.
            </div>
            <div>
              &bull; <span className="font-semibold text-orange-500">Liquidity Reject Exit:</span> when NIFTY touches the liquidity zone, exit if it retreats <input
                type="number"
                min={0}
                max={999}
                value={trendJumpLiqRejExit}
                disabled={disabled || !scalpingEnabled || !trendJumpEnabled || !trendJumpLiqEnabled}
                onChange={(e) => onChangeTrendJumpLiqRejExit(Math.max(0, Number(e.target.value) || 0))}
                className="w-12 h-5 px-1 border rounded text-center text-[11px] font-bold focus:outline-none align-middle"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />{" "}pts from the level (0 = off).
            </div>
            </>)}
          </div>
        </div>
      </div>

      {/* ── Strategy: Sumesh Scalp ── */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-cyan-400">
            Sumesh Scalp
          </span>
          <span className="text-[10px]" style={{ color: "var(--theme-popup-label)" }}>
            2× strong-body 5-min candles momentum on NIFTY 50
          </span>
        </div>
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <span className="text-[10px] font-semibold" style={{ color: sumeshEnabled ? "#22d3ee" : "var(--theme-popup-label)" }}>
            {sumeshEnabled ? "On" : "Off"}
          </span>
          <button
            type="button"
            disabled={disabled || !scalpingEnabled}
            onClick={() => onToggleSumesh(!sumeshEnabled)}
            className="w-8 h-4 rounded-full p-0.5 transition-colors relative"
            style={{
              background: sumeshEnabled
                ? "#06b6d4"
                : "var(--theme-toggle-off, var(--theme-popup-field-border))",
              cursor: disabled || !scalpingEnabled ? "not-allowed" : "pointer",
              opacity: disabled || !scalpingEnabled ? 0.5 : 1,
            }}
          >
            <div
              className="w-3 h-3 rounded-full bg-white transition-transform"
              style={{
                transform: sumeshEnabled ? "translateX(16px)" : "translateX(0px)",
              }}
            />
          </button>
        </label>
      </div>

      <div
        className="flex flex-col gap-3 pl-3 border-l-2"
        style={{ borderColor: "rgba(34,211,238,0.35)", display: sumeshEnabled ? undefined : "none" }}
      >
        <div
          className="p-3 rounded-lg border space-y-3"
          style={{
            background: "var(--theme-popup-bg)",
            borderColor: "var(--theme-popup-field-border)",
          }}
        >
          <div className="flex flex-wrap items-center gap-4">
            {/* Min Candle Body — Sumesh */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                Candle 1 Body:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={1}
                  max={999}
                  value={sumeshMinBody}
                  disabled={disabled || !scalpingEnabled || !sumeshEnabled}
                  onChange={(e) => onChangeSumeshMinBody(Math.max(1, Number(e.target.value) || 20))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  Nifty pts
                </span>
              </div>
            </div>

            {/* Min Candle Body 2 — Sumesh */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                Candle 2 Body:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={1}
                  max={999}
                  value={sumeshMinBody2}
                  disabled={disabled || !scalpingEnabled || !sumeshEnabled}
                  onChange={(e) => onChangeSumeshMinBody2(Math.max(1, Number(e.target.value) || 20))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  Nifty pts
                </span>
              </div>
            </div>

            <div className="flex items-center gap-4 rounded-md border px-3 py-1.5" style={{ borderColor: "var(--theme-popup-border)", background: "var(--theme-popup-field-bg)" }}>
            {/* Scalp SL — Sumesh */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                SL:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={0}
                  max={999}
                  value={sumeshSlPoints}
                  disabled={disabled || !scalpingEnabled || !sumeshEnabled}
                  onChange={(e) => onChangeSumeshSlPoints(Math.max(0, Number(e.target.value) || 0))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  pts
                </span>
              </div>
            </div>

            {/* SL hold — Sumesh */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                SL Hold:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={1}
                  max={600}
                  value={sumeshSlHoldSec}
                  disabled={disabled || !scalpingEnabled || !sumeshEnabled}
                  onChange={(e) => onChangeSumeshSlHoldSec(Math.max(1, Math.round(Number(e.target.value) || 80)))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  sec
                </span>
              </div>
            </div>
            </div>
            <div className="flex items-center gap-3 rounded-md border px-3 py-1.5" style={{ borderColor: "var(--theme-popup-border)", background: "var(--theme-popup-field-bg)" }}>
            {/* Respect Liquidity — sumesh */}
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={sumeshLiqEnabled}
                disabled={disabled || !scalpingEnabled || !sumeshEnabled}
                onChange={(e) => onChangeSumeshLiqEnabled(e.target.checked)}
                className="h-3.5 w-3.5 accent-cyan-500"
              />
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                Respect Liquidity:
              </span>
            </label>
            <div className="flex items-center gap-1">
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                up
              </span>
              <input
                type="number"
                min={0}
                max={999}
                value={sumeshLiqBufUp}
                disabled={disabled || !scalpingEnabled || !sumeshEnabled || !sumeshLiqEnabled}
                onChange={(e) => onChangeSumeshLiqBufUp(Math.max(0, Number(e.target.value) || 0))}
                className="w-14 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />
            </div>
            <div className="flex items-center gap-1">
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                dn
              </span>
              <input
                type="number"
                min={0}
                max={999}
                value={sumeshLiqBufDown}
                disabled={disabled || !scalpingEnabled || !sumeshEnabled || !sumeshLiqEnabled}
                onChange={(e) => onChangeSumeshLiqBufDown(Math.max(0, Number(e.target.value) || 0))}
                className="w-14 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                pts
              </span>
            </div>
            </div>
          </div>

          <div className="text-[11px] space-y-1.5" style={{ color: "var(--theme-popup-label)" }}>
            <div>
              &bull; <span className="font-semibold text-cyan-400">Setup:</span> on NIFTY 50 <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>5-min</span> candles — two consecutive candles in the same direction: 1st body ≥ <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>{sumeshMinBody}+ pts</span>, 2nd body ≥ <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>{sumeshMinBody2}+ pts</span>. Two greens → CE momentum; two reds → PE momentum.
            </div>
            <div>
              &bull; <span className="font-semibold text-cyan-400">Trigger:</span> during the next (live) 5-min candle, once NIFTY runs +<input
                type="number"
                min={0}
                max={999}
                value={sumeshTriggerPts}
                disabled={disabled || !scalpingEnabled || !sumeshEnabled}
                onChange={(e) => onChangeSumeshTriggerPts(Math.max(0, Number(e.target.value) || 5))}
                className="w-10 h-5 px-1 border rounded text-center text-[11px] font-bold focus:outline-none align-middle"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />{" "}pts past that candle&apos;s open in the same direction → BUY. Fires once per 5-min candle; after a BUY it stays off until an opposite-colour candle completes.
            </div>
            <div>
              &bull; <span className="font-semibold text-cyan-400">Early gate:</span> if the 2nd candle itself is still live and NIFTY runs <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>{sumeshMinBody2} + {sumeshTriggerPts} pts</span> past its open in the same direction → BUY inside the 2nd candle, no 3rd-candle wait.
            </div>
            <div>
              &bull; <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>Verification:</span> Option premium must be +{scalpingPremiumConfirmPct}% above its price at the live candle&apos;s open. Same Min Tgt + Buffer exit as Live Reversal (exit fires after a {scalpingMinTargetHoldSec}s hold below the floor). SL: exits if LTP stays at or below <span className="font-bold text-rose-400">&minus;{sumeshSlPoints} pts</span> for {sumeshSlHoldSec} seconds straight.
            </div>
            {sumeshLiqEnabled && (<>
            <div>
              &bull; <span className="font-semibold text-cyan-400">Respect Liquidity:</span> a trigger landing inside a liquidity swing&apos;s wick zone (min 1 pt) widened by &minus;{sumeshLiqBufDown}/+{sumeshLiqBufUp} pts on the trade side holds until price clears the level + buffer.
            </div>
            <div>
              &bull; <span className="font-semibold text-cyan-400">Liquidity Reject Exit:</span> when NIFTY touches the liquidity zone, exit if it retreats <input
                type="number"
                min={0}
                max={999}
                value={sumeshLiqRejExit}
                disabled={disabled || !scalpingEnabled || !sumeshEnabled || !sumeshLiqEnabled}
                onChange={(e) => onChangeSumeshLiqRejExit(Math.max(0, Number(e.target.value) || 0))}
                className="w-12 h-5 px-1 border rounded text-center text-[11px] font-bold focus:outline-none align-middle"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />{" "}pts from the level (0 = off).
            </div>
            </>)}
          </div>
        </div>
      </div>

      {/* ── Strategy: Suresh Scalp ── */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-fuchsia-400">
            Suresh Scalp
          </span>
          <span className="text-[10px]" style={{ color: "var(--theme-popup-label)" }}>
            5-min pivot-level breakout momentum on NIFTY 50
          </span>
        </div>
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <span className="text-[10px] font-semibold" style={{ color: sureshEnabled ? "#e879f9" : "var(--theme-popup-label)" }}>
            {sureshEnabled ? "On" : "Off"}
          </span>
          <button
            type="button"
            disabled={disabled || !scalpingEnabled}
            onClick={() => onToggleSuresh(!sureshEnabled)}
            className="w-8 h-4 rounded-full p-0.5 transition-colors relative"
            style={{
              background: sureshEnabled
                ? "#d946ef"
                : "var(--theme-toggle-off, var(--theme-popup-field-border))",
              cursor: disabled || !scalpingEnabled ? "not-allowed" : "pointer",
              opacity: disabled || !scalpingEnabled ? 0.5 : 1,
            }}
          >
            <div
              className="w-3 h-3 rounded-full bg-white transition-transform"
              style={{
                transform: sureshEnabled ? "translateX(16px)" : "translateX(0px)",
              }}
            />
          </button>
        </label>
      </div>

      <div
        className="flex flex-col gap-3 pl-3 border-l-2"
        style={{ borderColor: "rgba(232,121,249,0.35)", display: sureshEnabled ? undefined : "none" }}
      >
        <div
          className="p-3 rounded-lg border space-y-3"
          style={{
            background: "var(--theme-popup-bg)",
            borderColor: "var(--theme-popup-field-border)",
          }}
        >
          <div className="flex flex-wrap items-center gap-4">
            {/* Min Candle Body — Suresh */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                Candle Body:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={1}
                  max={999}
                  value={sureshMinBody}
                  disabled={disabled || !scalpingEnabled || !sureshEnabled}
                  onChange={(e) => onChangeSureshMinBody(Math.max(1, Number(e.target.value) || 20))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  Nifty pts
                </span>
              </div>
            </div>

            <div className="flex items-center gap-4 rounded-md border px-3 py-1.5" style={{ borderColor: "var(--theme-popup-border)", background: "var(--theme-popup-field-bg)" }}>
            {/* Scalp SL — Suresh */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                SL:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={0}
                  max={999}
                  value={sureshSlPoints}
                  disabled={disabled || !scalpingEnabled || !sureshEnabled}
                  onChange={(e) => onChangeSureshSlPoints(Math.max(0, Number(e.target.value) || 0))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  pts
                </span>
              </div>
            </div>

            {/* SL hold — Suresh */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                SL Hold:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={1}
                  max={600}
                  value={sureshSlHoldSec}
                  disabled={disabled || !scalpingEnabled || !sureshEnabled}
                  onChange={(e) => onChangeSureshSlHoldSec(Math.max(1, Math.round(Number(e.target.value) || 80)))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  sec
                </span>
              </div>
            </div>
            </div>
          </div>

          <div className="text-[11px] space-y-1.5" style={{ color: "var(--theme-popup-label)" }}>
            <div>
              &bull; <span className="font-semibold text-fuchsia-400">Setup:</span> on NIFTY 50 <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>5-min</span> candles — a completed candle whose body of <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>{sureshMinBody}+ pts</span> <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>crosses a daily pivot level</span> (P / R1 / R2 / R3 / S1 / S2 / S3): opens one side, closes beyond it. Upward cross → CE; downward cross → PE.
            </div>
            <div>
              &bull; <span className="font-semibold text-fuchsia-400">Strong cross:</span> 75%+ of the body is past the level → next candle becomes the trigger candle.
            </div>
            <div>
              &bull; <span className="font-semibold text-fuchsia-400">Weak cross:</span> under 75% → we check the next candle: if it&apos;s the same color and its whole body is past the level, the candle after it triggers. If it&apos;s the wrong color but still holds past the level, we give it one more candle — a same-color one then arms the candle after it. Anything else: cancelled.
            </div>
            <div>
              &bull; <span className="font-semibold text-fuchsia-400">Trigger:</span> during the next (live) 5-min candle, once NIFTY runs +<input
                type="number"
                min={0}
                max={999}
                value={sureshTriggerPts}
                disabled={disabled || !scalpingEnabled || !sureshEnabled}
                onChange={(e) => onChangeSureshTriggerPts(Math.max(0, Number(e.target.value) || 5))}
                className="w-10 h-5 px-1 border rounded text-center text-[11px] font-bold focus:outline-none align-middle"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />{" "}pts past that candle&apos;s open in the same direction and holds it for{" "}
              <input
                type="number"
                min={1}
                max={600}
                value={sureshHoldSec}
                disabled={disabled || !scalpingEnabled || !sureshEnabled}
                onChange={(e) => onChangeSureshHoldSec(Math.max(1, Math.round(Number(e.target.value) || 5)))}
                className="w-10 h-5 px-1 border rounded text-center text-[11px] font-bold focus:outline-none align-middle"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />{" "}sec — the break starting within the first{" "}
              <input
                type="number"
                min={1}
                max={300}
                value={sureshMaxSec}
                disabled={disabled || !scalpingEnabled || !sureshEnabled}
                onChange={(e) => onChangeSureshMaxSec(Math.max(1, Math.round(Number(e.target.value) || 30)))}
                className="w-10 h-5 px-1 border rounded text-center text-[11px] font-bold focus:outline-none align-middle"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />{" "}sec → BUY. Fires once per 5-min candle.
            </div>
            <div>
              &bull; <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>Verification:</span> Option premium must be +{scalpingPremiumConfirmPct}% above its price at the live candle&apos;s open. Same Min Tgt + Buffer exit as Live Reversal (exit fires after a {scalpingMinTargetHoldSec}s hold below the floor). SL: exits if LTP stays at or below <span className="font-bold text-rose-400">&minus;{sureshSlPoints} pts</span> for {sureshSlHoldSec} seconds straight.
            </div>
          </div>
        </div>
      </div>

      {/* ── Strategy: Labhesh Scalp ── */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-blue-400">
            Labhesh Scalp
          </span>
          <span className="text-[10px]" style={{ color: "var(--theme-popup-label)" }}>
            5-min {labheshLookback}-candle high/low breakout on NIFTY 50
          </span>
        </div>
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <span className="text-[10px] font-semibold" style={{ color: labheshEnabled ? "#60a5fa" : "var(--theme-popup-label)" }}>
            {labheshEnabled ? "On" : "Off"}
          </span>
          <button
            type="button"
            disabled={disabled || !scalpingEnabled}
            onClick={() => onToggleLabhesh(!labheshEnabled)}
            className="w-8 h-4 rounded-full p-0.5 transition-colors relative"
            style={{
              background: labheshEnabled
                ? "#3b82f6"
                : "var(--theme-toggle-off, var(--theme-popup-field-border))",
              cursor: disabled || !scalpingEnabled ? "not-allowed" : "pointer",
              opacity: disabled || !scalpingEnabled ? 0.5 : 1,
            }}
          >
            <div
              className="w-3 h-3 rounded-full bg-white transition-transform"
              style={{
                transform: labheshEnabled ? "translateX(16px)" : "translateX(0px)",
              }}
            />
          </button>
        </label>
      </div>

      <div
        className="flex flex-col gap-3 pl-3 border-l-2"
        style={{ borderColor: "rgba(96,165,250,0.35)", display: labheshEnabled ? undefined : "none" }}
      >
        <div
          className="p-3 rounded-lg border space-y-3"
          style={{
            background: "var(--theme-popup-bg)",
            borderColor: "var(--theme-popup-field-border)",
          }}
        >
          <div className="flex flex-wrap items-center gap-4">
            {/* Lookback — Labhesh */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                Lookback:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={labheshLookback}
                  disabled={disabled || !scalpingEnabled || !labheshEnabled}
                  onChange={(e) => onChangeLabheshLookback(Math.max(1, Math.round(Number(e.target.value) || 10)))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  candles
                </span>
              </div>
            </div>

            <div className="flex items-center gap-4 rounded-md border px-3 py-1.5" style={{ borderColor: "var(--theme-popup-border)", background: "var(--theme-popup-field-bg)" }}>
            {/* Scalp SL — Labhesh */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                SL:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={0}
                  max={999}
                  value={labheshSlPoints}
                  disabled={disabled || !scalpingEnabled || !labheshEnabled}
                  onChange={(e) => onChangeLabheshSlPoints(Math.max(0, Number(e.target.value) || 0))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  pts
                </span>
              </div>
            </div>

            {/* SL hold — Labhesh */}
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                SL Hold:
              </span>
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={1}
                  max={600}
                  value={labheshSlHoldSec}
                  disabled={disabled || !scalpingEnabled || !labheshEnabled}
                  onChange={(e) => onChangeLabheshSlHoldSec(Math.max(1, Math.round(Number(e.target.value) || 80)))}
                  className="w-16 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                />
                <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                  sec
                </span>
              </div>
            </div>
            </div>
            <div className="flex items-center gap-3 rounded-md border px-3 py-1.5" style={{ borderColor: "var(--theme-popup-border)", background: "var(--theme-popup-field-bg)" }}>
            {/* Respect Liquidity — labhesh */}
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={labheshLiqEnabled}
                disabled={disabled || !scalpingEnabled || !labheshEnabled}
                onChange={(e) => onChangeLabheshLiqEnabled(e.target.checked)}
                className="h-3.5 w-3.5 accent-blue-500"
              />
              <span className="text-xs font-medium" style={{ color: "var(--theme-popup-text)" }}>
                Respect Liquidity:
              </span>
            </label>
            <div className="flex items-center gap-1">
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                up
              </span>
              <input
                type="number"
                min={0}
                max={999}
                value={labheshLiqBufUp}
                disabled={disabled || !scalpingEnabled || !labheshEnabled || !labheshLiqEnabled}
                onChange={(e) => onChangeLabheshLiqBufUp(Math.max(0, Number(e.target.value) || 0))}
                className="w-14 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />
            </div>
            <div className="flex items-center gap-1">
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                dn
              </span>
              <input
                type="number"
                min={0}
                max={999}
                value={labheshLiqBufDown}
                disabled={disabled || !scalpingEnabled || !labheshEnabled || !labheshLiqEnabled}
                onChange={(e) => onChangeLabheshLiqBufDown(Math.max(0, Number(e.target.value) || 0))}
                className="w-14 h-7 px-2 border rounded text-center text-xs font-semibold focus:outline-none"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />
              <span className="text-[11px] font-medium" style={{ color: "var(--theme-popup-label)" }}>
                pts
              </span>
            </div>
            </div>
          </div>

          <div className="text-[11px] space-y-1.5" style={{ color: "var(--theme-popup-label)" }}>
            <div>
              &bull; <span className="font-semibold text-blue-400">Setup:</span> on NIFTY 50 <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>5-min</span> candles — the highest high and lowest low (wicks included) of the previous <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>{labheshLookback}</span> completed candles are the breakout levels.
            </div>
            <div>
              &bull; <span className="font-semibold text-blue-400">Trigger:</span> during the live 5-min candle, NIFTY running +<input
                type="number"
                min={0}
                max={999}
                value={labheshBreakPts}
                disabled={disabled || !scalpingEnabled || !labheshEnabled}
                onChange={(e) => onChangeLabheshBreakPts(Math.max(0, Number(e.target.value) || 5))}
                className="w-10 h-5 px-1 border rounded text-center text-[11px] font-bold focus:outline-none align-middle"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />{" "}pts above that high → BUY CE, or the same below that low → BUY PE — either way the level must hold for{" "}
              <input
                type="number"
                min={1}
                max={600}
                value={labheshSustainSec}
                disabled={disabled || !scalpingEnabled || !labheshEnabled}
                onChange={(e) => onChangeLabheshSustainSec(Math.max(1, Math.round(Number(e.target.value) || 30)))}
                className="w-10 h-5 px-1 border rounded text-center text-[11px] font-bold focus:outline-none align-middle"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />{" "}sec. Fires once per 5-min candle; after a BUY it stays off until an opposite-colour candle completes.
            </div>
            <div>
              &bull; <span className="font-semibold" style={{ color: "var(--theme-popup-text)" }}>Verification:</span> Option premium must be +{scalpingPremiumConfirmPct}% above its price at the live candle&apos;s open. Same Min Tgt + Buffer exit as Live Reversal (exit fires after a {scalpingMinTargetHoldSec}s hold below the floor). SL: exits if LTP stays at or below <span className="font-bold text-rose-400">&minus;{labheshSlPoints} pts</span> for {labheshSlHoldSec} seconds straight.
            </div>
            {labheshLiqEnabled && (<>
            <div>
              &bull; <span className="font-semibold text-blue-400">Respect Liquidity:</span> a trigger landing inside a liquidity swing&apos;s wick zone (min 1 pt) widened by &minus;{labheshLiqBufDown}/+{labheshLiqBufUp} pts on the trade side holds until price clears the level + buffer.
            </div>
            <div>
              &bull; <span className="font-semibold text-blue-400">Liquidity Reject Exit:</span> when NIFTY touches the liquidity zone, exit if it retreats <input
                type="number"
                min={0}
                max={999}
                value={labheshLiqRejExit}
                disabled={disabled || !scalpingEnabled || !labheshEnabled || !labheshLiqEnabled}
                onChange={(e) => onChangeLabheshLiqRejExit(Math.max(0, Number(e.target.value) || 0))}
                className="w-12 h-5 px-1 border rounded text-center text-[11px] font-bold focus:outline-none align-middle"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  borderColor: "var(--theme-popup-field-border)",
                }}
              />{" "}pts from the level (0 = off).
            </div>
            </>)}
          </div>
        </div>
      </div>

      {/* ── NIFTY 50 Live Master Feed Strip ── */}
      <div
        className="p-2.5 rounded-lg border flex flex-wrap items-center justify-between gap-2"
        style={{
          background: "var(--theme-popup-field-bg)",
          borderColor: "var(--theme-popup-field-border)",
        }}
      >
        <div className="flex items-center gap-2">
          <span className="relative flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
            <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
          </span>
          <span className="text-xs font-bold text-emerald-400">NIFTY 50</span>
          {niftyLiveCandle && (
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/5" style={{ color: "var(--theme-popup-text)" }}>
              {niftyLiveCandle.time.slice(-8)} ({niftyLiveCandle.elapsedSeconds}s)
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[11px]">
          {/* Nifty Prev Candle */}
          {niftyPrevCandle ? (
            <div className="flex items-center gap-1.5">
              <span style={{ color: "var(--theme-popup-label)" }}>Prev:</span>
              <span className={`px-1 rounded text-[10px] font-bold ${niftyPrevCandle.isGreen ? "bg-emerald-500/20 text-emerald-400" : "bg-rose-500/20 text-rose-400"}`}>
                {niftyPrevCandle.isGreen ? "GREEN" : "RED"}
              </span>
              <span style={{ color: "var(--theme-popup-text)" }}>
                {niftyPrevCandle.height} pts
              </span>
            </div>
          ) : (
            <span style={{ color: "var(--theme-popup-label)" }}>Prev: loading...</span>
          )}

          {/* Nifty Live Candle */}
          {niftyLiveCandle && (
            <div className="flex items-center gap-1.5 font-mono">
              <span style={{ color: "var(--theme-popup-label)" }}>Live:</span>
              <span className="font-bold" style={{ color: "var(--theme-popup-text)" }}>
                {niftyLiveCandle.ltp.toFixed(2)}
              </span>
              <span className={`font-semibold ${niftyLiveCandle.change >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
                {niftyLiveCandle.change >= 0 ? `+${niftyLiveCandle.change}` : niftyLiveCandle.change} pts
              </span>
            </div>
          )}
        </div>
      </div>

      {/* ── Waiting + Active Symbols Scalping List ── */}
      <div className="flex flex-col gap-2 mt-1">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>
            Symbols ({scalpTrades.length})
          </span>
          <span className="text-[10px]" style={{ color: "var(--theme-popup-label)" }}>
            Select symbols to include in scalping
          </span>
        </div>

        {scalpTrades.length === 0 ? (
          <div
            className="p-4 rounded-lg border text-center text-xs"
            style={{
              background: "var(--theme-popup-bg)",
              borderColor: "var(--theme-popup-field-border)",
              color: "var(--theme-popup-label)",
            }}
          >
            No waiting or active (not in position) trades. Add CE or PE symbols to enable scalping.
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {sortSymbolsByPairs(scalpTrades, (t) => t.symbol).map((t) => {
              const isCE = t.symbol.endsWith("CE");
              const isPE = t.symbol.endsWith("PE");
              const isChecked = scalpingSymbols[t.symbol] ?? true; // default true if not set
              const candleData = symbolCandles[t.symbol];

              return (
                <div
                  key={t.symbol}
                  className="p-3 rounded-lg border transition-all"
                  style={{
                    background: "var(--theme-popup-bg)",
                    borderColor: isChecked && scalpingEnabled ? (isCE ? "rgba(16, 185, 129, 0.35)" : "rgba(244, 63, 94, 0.35)") : "var(--theme-popup-field-border)",
                  }}
                >
                  <div className={`flex ${isMobile ? "flex-col gap-2" : "flex-wrap items-center justify-between gap-3"}`}>
                    {/* Checkbox and Symbol Name Badge */}
                    <div className="flex items-center gap-2.5">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        disabled={disabled || !scalpingEnabled}
                        onChange={(e) => onToggleSymbol(t.symbol, e.target.checked)}
                        className={`h-4 w-4 cursor-pointer rounded ${isCE ? "accent-emerald-500" : "accent-rose-500"}`}
                      />

                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-xs font-bold" style={{ color: "var(--theme-popup-text)" }}>
                          {t.symbol}
                        </span>
                        <span
                          className={`text-[10px] font-bold px-1.5 py-0.2 rounded border ${
                            isCE
                              ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/30"
                              : isPE
                              ? "bg-rose-500/15 text-rose-400 border-rose-500/30"
                              : "bg-blue-500/15 text-blue-400 border-blue-500/30"
                          }`}
                        >
                          {isCE ? "CE" : isPE ? "PE" : "SYM"}
                        </span>
                        <span
                          className={`text-[10px] px-1 rounded font-mono ${t.label === "ACTIVE" ? "bg-blue-500/15 text-blue-400" : t.label === "IN POSITION" ? "bg-amber-500/15 text-amber-400" : "bg-white/5"}`}
                          style={t.label === "WAITING" ? { color: "var(--theme-popup-label)" } : undefined}
                        >
                          {t.label}
                        </span>
                      </div>
                    </div>

                    {/* Candle Metrics: Previous Candle & Live Candle */}
                    <div className={`flex ${isMobile ? "flex-col gap-1.5 pl-6" : "items-center gap-4"} text-[11px]`}>
                      {/* Previous Candle */}
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-semibold text-[10px]" style={{ color: "var(--theme-popup-label)" }}>
                          PREV:
                        </span>
                        {candleData?.prevCandle ? (
                          <>
                            <span style={{ color: "var(--theme-popup-text)" }}>
                              O: ₹{candleData.prevCandle.open.toFixed(1)}
                            </span>
                            <span style={{ color: "var(--theme-popup-text)" }}>
                              C: ₹{candleData.prevCandle.close.toFixed(1)}
                            </span>
                            <span
                              className={`font-semibold px-1 rounded text-[10px] ${
                                candleData.prevCandle.isGreen
                                  ? "bg-emerald-500/15 text-emerald-400"
                                  : "bg-rose-500/15 text-rose-400"
                              }`}
                            >
                              {candleData.prevCandle.height.toFixed(1)} pts
                            </span>
                          </>
                        ) : (
                          <span className="italic" style={{ color: "var(--theme-popup-label)" }}>
                            Awaiting 1st close
                          </span>
                        )}
                      </div>

                      {/* Live Candle */}
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-semibold text-[10px]" style={{ color: "var(--theme-popup-label)" }}>
                          LIVE:
                        </span>
                        {candleData?.liveCandle ? (
                          <>
                            <span style={{ color: "var(--theme-popup-text)" }}>
                              O: ₹{candleData.liveCandle.open.toFixed(1)}
                            </span>
                            <span className="font-bold" style={{ color: "var(--theme-popup-text)" }}>
                              LTP: ₹{candleData.liveCandle.ltp.toFixed(1)}
                            </span>
                            <span
                              className={`font-bold px-1.5 py-0.5 rounded text-[10px] ${
                                candleData.liveCandle.change >= 0
                                  ? "bg-emerald-500/20 text-emerald-400"
                                  : "bg-rose-500/20 text-rose-400"
                              }`}
                            >
                              {candleData.liveCandle.change >= 0 ? `+${candleData.liveCandle.change.toFixed(1)}` : candleData.liveCandle.change.toFixed(1)} pts
                            </span>
                          </>
                        ) : (
                          <span className="italic" style={{ color: "var(--theme-popup-label)" }}>
                            Connecting...
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
      </>
      )}
    </div>
  );
}
