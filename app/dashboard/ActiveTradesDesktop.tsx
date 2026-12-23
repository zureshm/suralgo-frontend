"use client";

import { useEffect, useState, useRef, type CSSProperties } from "react";
import { Activity, Zap, XCircle, Loader2, AlertTriangle, SkipForward, RefreshCw, Play, TrendingUp, CheckCircle2, Dog } from "lucide-react";
import styles from "./ActiveTrade.module.scss";
import type { ActiveTrade as ActiveTradeType, WaitingTrade } from "../store/TradeStore";
import { useTradeStore } from "../store/TradeStore";
import { sortSymbolsByPairs } from "@/lib/symbol-sort";
import { AutoTriggerRow, AutoExecuteExitRow } from "./TriggerRows";
import { useWatchlist } from "../store/WatchlistContext";
import { isBuyLog, isSellLog, collapseLogs } from "@/lib/trade-log-helpers";

function TradeLogsConsole({ logs }: { logs: string[] }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const prevLogsLengthRef = useRef(logs.length);

  useEffect(() => {
    const container = containerRef.current;
    if (container && logs.length > prevLogsLengthRef.current) {
      container.scrollTop = container.scrollHeight;
    }
    prevLogsLengthRef.current = logs.length;
  }, [logs]);

  return (
    <div
      className={styles.tradeLogs}
      ref={containerRef}
      style={{ minHeight: 220, maxHeight: 300 }}
    >
      {collapseLogs(logs).map(({ text: line, count }, i) => {
        const isBuy = isBuyLog(line);
        const isSell = isSellLog(line);
        const lineClass = isBuy
          ? `${styles.logLine} ${styles.logBuy}`
          : isSell
          ? `${styles.logLine} ${styles.logSell}`
          : styles.logLine;

        return (
          <div
            key={i}
            className={lineClass}
            dangerouslySetInnerHTML={{
              __html: line
                .replace(
                  /₹ ?(\d+(?:\.\d+)?)/g,
                  `<span class="${styles.rsGold}">₹$1</span>`
                )
                .replace(
                  /at (\d{2}:\d{2}(?::\d{2})?)/g,
                  `at <span class="${styles.cyanTime}">$1</span>`
                )
                .replace(
                  /(Trade P\/L|Total P\/L): (-?\d+(?:\.\d+)?)/g,
                  (match, label, plValue) => {
                    const isProfit = !plValue.startsWith("-");
                    const className = isProfit ? styles.plProfit : styles.plLoss;
                    return `<span class="${className}">${label}: ${plValue}</span>`;
                  }
                ) + (count > 1 ? ` <span class="${styles.logCount}">×${count}</span>` : ""),
            }}
          />
        );
      })}
    </div>
  );
}

type TradeLeg = {
  buyPrice: number;
  buyTime?: string;
  sellPrice?: number;
  sellTime?: string;
  points?: number;
  pnl?: number;
  running: boolean;
};

const FILL_PRICE_RE = /(?:for |at )₹\s?(\d+(?:\.\d+)?)/;
const EXIT_LOG_RE = /SELL triggered|REEXIT triggered|SELL manually|MANUAL END CYCLE|STOPLOSS hit|TARGET hit|SCALP SL hit|WATCHDOG|AUTO EXECUTE EXIT|AUTO SELL triggered/i;
const ENTRY_LOG_RE = /(?:BUY|BOOMBUY|REENTER|RE-ENTRY)[^₹]*triggered|fired from buffer/i;
const WATCHDOG_BUY_RE = /WATCHDOG (?:(?:REVERSAL|TREND|JUMPING|SUMESH|SURESH|LABHESH|BURST) )?SCALPING BUY/i;
const TRADE_PL_RE = /Trade P\/L: (-?\d+(?:\.\d+)?)/;
const CYCLE_DONE_RE = /^Cycle \d+\/\d+ completed/;
const LOG_TIME_RE = /at (\d{1,2}:\d{2}(?::\d{2})?)/g;

function parseTradeLegs(logs: string[]): TradeLeg[] {
  const legs: TradeLeg[] = [];
  let open: TradeLeg | null = null;
  for (const line of logs) {
    const plMatch = line.match(TRADE_PL_RE);
    if (plMatch) {
      const last = legs[legs.length - 1];
      if (last) last.pnl = Number(plMatch[1]);
      continue;
    }
    if (CYCLE_DONE_RE.test(line)) {
      if (open) open.running = false;
      open = null;
      continue;
    }
    const priceMatch = line.match(FILL_PRICE_RE);
    if (!priceMatch) continue;
    const price = Number(priceMatch[1]);
    const timeMatches = [...line.matchAll(LOG_TIME_RE)];
    const time = timeMatches.length ? timeMatches[timeMatches.length - 1][1] : undefined;
    if (WATCHDOG_BUY_RE.test(line)) {
      if (open) open.running = false;
      open = { buyPrice: price, buyTime: time, running: true };
      legs.push(open);
      continue;
    }
    if (EXIT_LOG_RE.test(line)) {
      if (open) {
        open.sellPrice = price;
        open.sellTime = time;
        open.points = price - open.buyPrice;
        open.running = false;
        open = null;
      }
      continue;
    }
    if (ENTRY_LOG_RE.test(line)) {
      if (open) open.running = false;
      open = { buyPrice: price, buyTime: time, running: true };
      legs.push(open);
    }
  }
  return legs;
}

function TradeSummaryPanel({ logs, ltp, qty }: { logs: string[]; ltp: number | undefined; qty: number }) {
  const legs = parseTradeLegs(logs);
  const ltpOk = Number.isFinite(ltp);
  return (
    <div
      style={{
        flex: "1 1 50%",
        minWidth: 0,
        marginTop: 10,
        borderRadius: 8,
        background: "var(--theme-popup-subcard-bg)",
        padding: "10px 12px",
        fontSize: 11,
        lineHeight: 1.6,
        fontVariantNumeric: "tabular-nums",
        minHeight: 220,
        maxHeight: 300,
        overflowY: "auto",
      }}
    >
      {legs.length === 0 && (
        <div style={{ color: "var(--theme-text-gray-500)" }}>Waiting for first trade…</div>
      )}
      {legs.map((leg, i) => {
        const pts = leg.running
          ? (ltpOk ? (ltp as number) - leg.buyPrice : undefined)
          : leg.points;
        const pl = leg.running
          ? (pts !== undefined ? pts * qty : undefined)
          : (leg.pnl ?? (leg.points !== undefined ? leg.points * qty : undefined));
        return (
          <div
            key={i}
            style={{
              padding: "5px 0",
              borderTop: i > 0 ? "1px solid var(--theme-border-light)" : undefined,
            }}
          >
            <div
              style={{
                background: "var(--theme-btn-add)",
                color: "var(--theme-btn-add-text)",
                fontWeight: 700,
                padding: "2px 12px",
                margin: "0 -12px 2px",
              }}
            >
              Trade {i + 1}{leg.buyTime ? ` · ${leg.buyTime}` : ""}
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <span>BUY ₹{leg.buyPrice.toFixed(2)}</span>
              {leg.running ? (
                <span style={{ fontWeight: 700 }}>
                  RUNNING{ltpOk ? ` ₹${(ltp as number).toFixed(2)}` : ""}
                </span>
              ) : (
                <span>
                  SELL {leg.sellPrice !== undefined ? `₹${leg.sellPrice.toFixed(2)}` : "—"}
                  {leg.sellTime ? ` · ${leg.sellTime}` : ""}
                </span>
              )}
            </div>
            <div>
              Points: {pts !== undefined ? `${pts >= 0 ? "+" : ""}${pts.toFixed(2)}` : "—"}
              {" · "}
              <span className={pl !== undefined ? (pl >= 0 ? styles.profit : styles.loss) : undefined}>
                P/L: {pl !== undefined ? `₹${pl.toFixed(2)}` : "—"}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function renderSymbolWithBadge(symbol: string) {
  const badgeStyle = (bg: string) => ({
    backgroundColor: bg,
    color: "#ffffff",
    padding: "1px 4px",
    borderRadius: 3,
    fontWeight: 700,
    marginLeft: 2,
    display: "inline-block",
    lineHeight: 1.1,
  });
  if (symbol.endsWith("CE")) {
    return (
      <span>
        <span style={{ color: "#16a34a" }}>{symbol.slice(0, -2)}</span>
        <span style={badgeStyle("#16a34a")}>CE</span>
      </span>
    );
  }
  if (symbol.endsWith("PE")) {
    return (
      <span>
        <span style={{ color: "#dc2626" }}>{symbol.slice(0, -2)}</span>
        <span style={badgeStyle("#dc2626")}>PE</span>
      </span>
    );
  }
  return <span>{symbol}</span>;
}

const cardStyle: CSSProperties = {
  border: "1px solid var(--theme-popup-field-border)",
  borderRadius: 10,
  background: "var(--theme-popup-subcard-bg)",
  borderTop: "1px solid var(--theme-popup-field-border)",
};

type Props = {
  activeTrades: ActiveTradeType[];
  waitingTrades: WaitingTrade[];
  activeLtps: Record<string, number>;
  isHydrated: boolean;
  onManualExit: (symbol: string, exitPrice: string, pnl: number, lastCandleTime: string) => void;
  onCancelWaiting: (symbol: string) => void;
};

export default function ActiveTradesDesktop({
  activeTrades,
  waitingTrades,
  activeLtps,
  isHydrated,
  onManualExit,
  onCancelWaiting,
}: Props) {
  const [mounted, setMounted] = useState(false);
  const { removeTradeAndFreeSymbol, forceBuyEnabled, initializedSymbols, symbolHistoryStatus, aiSuggestions, aiGuardActive, aiRegime, aiSymbolEnabled, niftySignalBindings, scalpingWatchdogArmed } = useTradeStore();

  const [pendingAction, setPendingAction] = useState<Record<string, "force-buy" | "end-cycle">>({});
  const [addedAtMap, setAddedAtMap] = useState<Record<string, number>>({});
  const { watchlist } = useWatchlist();
  const getLtp = (symbol: string) => activeLtps[symbol] ?? watchlist.find((item) => item.symbol === symbol)?.ltp ?? null;

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAddedAtMap((prev) => {
      const now = Date.now();
      const next: Record<string, number> = {};
      for (const t of waitingTrades) {
        next[t.symbol] = prev[t.symbol] ?? now;
      }
      return next;
    });
  }, [waitingTrades]);

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const hasLoading = waitingTrades.some((t) => !initializedSymbols.has(t.symbol));
    if (!hasLoading) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [waitingTrades, initializedSymbols]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMounted(true);
  }, []);

  const safeActiveTrades = sortSymbolsByPairs(mounted ? activeTrades : [], (t) => t.symbol);
  const safeWaitingTrades = sortSymbolsByPairs(mounted ? waitingTrades : [], (t) => t.symbol);

  const mergedTrades = sortSymbolsByPairs(
    [
      ...safeActiveTrades.map((t) => ({ kind: "active" as const, trade: t })),
      ...(mounted && isHydrated ? safeWaitingTrades : [])
        .filter((t) => initializedSymbols.has(t.symbol))
        .map((t) => ({ kind: "waiting" as const, trade: t })),
    ],
    (item) => item.trade.symbol
  );

  let activeCardIndex = 0;
  const renderActiveCard = (t: ActiveTradeType) => {
    const index = activeCardIndex++;
    return (
            <div key={t.symbol} className={styles.trade} style={cardStyle}>
              <div className={styles.tradeRow}>
                <div className={styles.tradeSymbol} style={{ fontWeight: 700 }}>
                  {renderSymbolWithBadge(t.symbol)}
                  {renderSignalIcon(t.symbol)}
                  {renderAiRegimeBadge(t.symbol)}
                </div>
              </div>

              <div style={{ display: "flex", justifyContent: aiGuardActive ? "space-between" : "flex-end", alignItems: "center", marginTop: "2px", marginBottom: "4px" }}>
                {renderAiToggle(t.symbol)}
                <div className={styles.tradeRight} style={!aiGuardActive ? { position: "relative", marginBottom: -32, bottom: 32 } : undefined}>
                  {(() => {
                    const ltp = activeLtps[t.symbol];
                    const entry = Number(t.entryPrice);
                    const qty = t.lotSize * t.lotValue;
                    const unrealized =
                      t.inPosition && Number.isFinite(ltp) && Number.isFinite(entry)
                        ? (ltp - entry) * qty
                        : 0;
                    const livePnl = t.pnl + unrealized;

                    return (
                      <div
                        className={`${styles.tradeMeta} ${
                          livePnl >= 0 ? styles.profit : styles.loss
                        }`}
                        style={{ fontSize: 16 }}
                      >
                        {livePnl.toFixed(2)}
                      </div>
                    );
                  })()}

                  {t.status === "ACTIVE" && (
                    <button
                      className={`${styles.tradeAction} ${styles.dark}`}
                      type="button"
                      onClick={() => {
                        const ltp = activeLtps[t.symbol];
                        const entry = Number(t.entryPrice);
                        const qty = t.lotSize * t.lotValue;
                        const unrealized =
                          t.inPosition && Number.isFinite(ltp) && Number.isFinite(entry)
                            ? (ltp - entry) * qty
                            : 0;
                        const livePnl = t.pnl + unrealized;

                        const now = new Date();
                        const hh = String(now.getHours()).padStart(2, "0");
                        const mm = String(now.getMinutes()).padStart(2, "0");
                        const ss = String(now.getSeconds()).padStart(2, "0");
                        const lastCandleTime = `${hh}:${mm}:${ss}`;

                        fetch(`/next-api/trades/${encodeURIComponent(t.symbol)}/exit`, {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ exitPrice: String(ltp ?? ""), lastCandleTime }),
                        }).catch(() => {});

                        onManualExit(t.symbol, String(ltp ?? ""), livePnl, lastCandleTime);
                      }}
                    >
                      EXIT
                    </button>
                  )}
                  {t.status === "COMPLETED" && (
                    <button
                      className={`${styles.tradeAction} ${styles.danger}`}
                      type="button"
                      onClick={() => {
                        fetch(`/next-api/trades/${encodeURIComponent(t.symbol)}/remove`, { method: "POST" }).catch(() => {});
                        removeTradeAndFreeSymbol(t.symbol);
                      }}
                    >
                      CLOSE
                    </button>
                  )}
                </div>
              </div>

              {/* AI Guard — Exit suggestion panel */}
              {(() => {
                const suggestion = aiSuggestions.find(
                  (s) => s.symbol === t.symbol && s.type === "EXIT_SUGGESTED" && !s.dismissed
                );
                if (!suggestion) return null;

                const ru = suggestion.marketRegime.toUpperCase();
                let themeColor = "#a855f7";
                let label = "AI suggests CAUTION (Sideways)";
                if (ru.includes("UP") || ru.includes("BULL")) {
                  themeColor = "#22c55e";
                  label = "AI confirms UPWARDS";
                } else if (ru.includes("DOWN") || ru.includes("BEAR")) {
                  themeColor = "#ef4444";
                  label = "AI suggests ending cycle";
                } else if (ru === "CHOPPY" || ru === "CHOP") {
                  themeColor = "#ec4899";
                  label = "AI suggests CHOPPY — exit";
                } else if (ru === "TRADEABLE") {
                  themeColor = "#06b6d4";
                  label = "AI confirms TRADEABLE";
                }

                return (
                  <div style={{
                    display: "flex",
                    flexDirection: "column",
                    borderRadius: "6px",
                    background: `${themeColor}14`,
                    border: `1px solid ${themeColor}40`,
                    marginTop: "15px",
                    marginBottom: "15px",
                    overflow: "hidden",
                    boxShadow: "0 4px 14px rgba(0, 0, 0, 0.18)",
                  }}>
                    <div style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      background: themeColor,
                      color: "#fff",
                      padding: "3px 8px",
                      fontSize: "11px",
                      fontWeight: 700,
                    }}>
                      <span style={{ overflowWrap: "anywhere" }}>{label}</span>
                      <button
                        type="button"
                        aria-label="Dismiss"
                        onClick={() => {
                          fetch(`/next-api/ai/dismiss`, {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ symbol: t.symbol }),
                          }).catch(() => {});
                        }}
                        style={{
                          border: "none",
                          background: "transparent",
                          color: "#fff",
                          cursor: "pointer",
                          fontSize: "13px",
                          fontWeight: 700,
                          lineHeight: 1,
                          padding: "0 2px",
                          flexShrink: 0,
                        }}
                      >
                        ×
                      </button>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: "6px", padding: "8px 10px" }}>
                    <div style={{ display: "flex", alignItems: "flex-start", gap: "8px" }}>
                      <AlertTriangle className="w-4 h-4" style={{ color: themeColor, flexShrink: 0, marginTop: "1px" }} />
                      <div style={{ flex: 1, minWidth: 0, fontSize: "12px", lineHeight: "16px", overflowWrap: "anywhere", wordBreak: "break-word" }}>
                        <span style={{ color: "var(--theme-text-gray-500)" }}>{suggestion.reason} ({suggestion.confidence}%)</span>
                      </div>
                    </div>
                    {t.inPosition && (
                    <div style={{ display: "flex", gap: "6px", marginLeft: "26px" }}>
                      <button
                        className={`${styles.waitingBtn} ${styles.dark}`}
                        type="button"
                        style={{ padding: "2px 8px", fontSize: "11px" }}
                        onClick={() => {
                          setPendingAction((prev) => ({ ...prev, [t.symbol]: "end-cycle" }));
                          fetch(`/next-api/trades/${encodeURIComponent(t.symbol)}/end-cycle`, { method: "POST" })
                            .catch(() => {})
                            .finally(() => setPendingAction((prev) => { const next = { ...prev }; delete next[t.symbol]; return next; }));
                        }}
                      >
                        End Cycle
                      </button>
                    </div>
                    )}
                    </div>
                  </div>
                );
              })()}

              {t.logs.length > 0 && (
                <div style={{ display: "flex", flexDirection: index % 2 === 1 ? "row-reverse" : "row", gap: 10, alignItems: "stretch" }}>
                <div style={{ position: "relative", flex: "1 1 50%", minWidth: 0 }}>
                  <TradeLogsConsole logs={t.logs} />
                  {forceBuyEnabled && t.status === "ACTIVE" && (() => {
                    const pending = pendingAction[t.symbol];
                    if (pending) {
                      return (
                        <div
                          style={{
                            position: "absolute",
                            bottom: 6,
                            right: 26,
                            width: 32,
                            height: 32,
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            borderRadius: 6,
                            border: "1px solid rgba(99,102,241,0.4)",
                            background: "rgba(99,102,241,0.15)",
                            color: "#6366f1",
                            zIndex: 1,
                          }}
                        >
                          <Loader2 className="w-4 h-4 animate-spin" />
                        </div>
                      );
                    }
                    if (!t.inPosition) {
                      return (
                        <button
                          type="button"
                          title="Force Buy"
                          onClick={() => {
                            setPendingAction((prev) => ({ ...prev, [t.symbol]: "force-buy" }));
                            fetch(`/next-api/trades/${encodeURIComponent(t.symbol)}/force-buy-active`, { method: "POST" })
                              .catch(() => {})
                              .finally(() => setPendingAction((prev) => { const next = { ...prev }; delete next[t.symbol]; return next; }));
                          }}
                          style={{
                            position: "absolute",
                            bottom: 6,
                            right: 26,
                            width: 32,
                            height: 32,
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            borderRadius: 6,
                            border: "1px solid rgba(34,197,94,0.4)",
                            background: "rgba(34,197,94,0.15)",
                            color: "#22c55e",
                            cursor: "pointer",
                            zIndex: 1,
                          }}
                        >
                          <Zap className="w-4 h-4" />
                        </button>
                      );
                    }
                    return (
                      <button
                        type="button"
                        title="End Cycle"
                        onClick={() => {
                          setPendingAction((prev) => ({ ...prev, [t.symbol]: "end-cycle" }));
                          fetch(`/next-api/trades/${encodeURIComponent(t.symbol)}/end-cycle`, { method: "POST" })
                            .catch(() => {})
                            .finally(() => setPendingAction((prev) => { const next = { ...prev }; delete next[t.symbol]; return next; }));
                        }}
                        style={{
                          position: "absolute",
                          bottom: 6,
                          right: 26,
                          width: 32,
                          height: 32,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          borderRadius: 6,
                          border: "1px solid rgba(245,158,11,0.4)",
                          background: "rgba(245,158,11,0.15)",
                          color: "#f59e0b",
                          cursor: "pointer",
                          zIndex: 1,
                        }}
                      >
                        <SkipForward className="w-4 h-4" />
                      </button>
                    );
                  })()}
                </div>
                <TradeSummaryPanel logs={t.logs} ltp={activeLtps[t.symbol]} qty={t.lotSize * t.lotValue} />
                </div>
              )}

              {forceBuyEnabled && (
                <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap", marginTop: 10, borderTop: "1px solid var(--theme-border-light)", paddingTop: 10 }}>
                  <AutoTriggerRow symbol={t.symbol} activeLtps={activeLtps} inPosition={t.inPosition} autoTriggerBuyPrice={t.autoTriggerBuyPrice} autoTriggerBuyMode={t.autoTriggerBuyMode} />
                  <span style={{ width: 1, alignSelf: "stretch", background: "var(--theme-border-light)" }} />
                  <AutoExecuteExitRow symbol={t.symbol} activeLtps={activeLtps} inPosition={t.inPosition} autoExecuteExitPrice={t.autoExecuteExitPrice} />
                </div>
              )}

              {/* Trade Configuration */}
              <div className={styles.tradeConfig}>
                <div className="text-xs" style={{ color: "var(--theme-text-gray-500)", display: "flex", alignItems: "center", justifyContent: "center", flexWrap: "wrap" }}>
                  <span>
                    Trades: {t.numberOfTrades} | SL: {t.stopLossNumberEnabled ? t.stopLossNumber : "OFF"} | Tgt: {t.targetPointsEnabled ? t.targetPoints : "OFF"} | TSL: {t.trailingAfterTargetEnabled ? t.trailingAfterTarget : "OFF"}
                    {t.minToHoldEnabled && ` | Min Tgt: ${t.minToHold}`}
                    {` | LTP: ${getLtp(t.symbol) ?? "—"} | Lot: ${t.lotSize} (${t.lotValue})`}
                  </span>
                  {t.scalpDog && scalpingWatchdogArmed && !t.inPosition && (
                    <span
                      title="Scalp Dog watching this symbol"
                      style={{ display: "inline-flex", alignItems: "center", marginLeft: 6, color: "#f59e0b" }}
                    >
                      <Dog size={13} strokeWidth={2.2} />
                    </span>
                  )}
                </div>
              </div>
            </div>
    );
  };

  const renderWaitingCard = (t: WaitingTrade) => (
              <div key={t.symbol} className={styles.trade} style={cardStyle}>
                <div className={styles.tradeRow}>
                  <div className={styles.tradeSymbol} style={{ fontWeight: 700 }}>
                    {renderSymbolWithBadge(t.symbol)}
                    {renderSignalIcon(t.symbol)}
                    {renderAiRegimeBadge(t.symbol)}
                    {(() => {
                      const histStatus = symbolHistoryStatus[t.symbol];
                      if (histStatus?.status === "ready") return null;
                      const isRetrying = histStatus?.status === "loading";
                      return (
                        <button
                          type="button"
                          title={isRetrying ? "Fetching history..." : "Retry history fetch"}
                          onClick={() => {
                            if (isRetrying) return;
                            fetch(`/next-api/trades/${encodeURIComponent(t.symbol)}/retry-history`, { method: "POST" }).catch(() => {});
                          }}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            justifyContent: "center",
                            marginLeft: 4,
                            border: "1px solid rgba(99,102,241,0.3)",
                            background: "rgba(99,102,241,0.1)",
                            color: "#6366f1",
                            borderRadius: 4,
                            padding: 2,
                            cursor: isRetrying ? "default" : "pointer",
                            flexShrink: 0,
                          }}
                        >
                          <RefreshCw className="w-3 h-3" style={isRetrying ? { animation: "spin 1s linear infinite" } : undefined} />
                        </button>
                      );
                    })()}
                  </div>
                  {renderAiToggle(t.symbol)}
                </div>

                <div className={styles.waitingActions}>
                  {forceBuyEnabled && (
                  <button
                    className={`${styles.waitingBtn} ${styles.dark}`}
                    type="button"
                    onClick={() => {
                      fetch(`/next-api/trades/${encodeURIComponent(t.symbol)}/force-buy`, { method: "POST" }).catch(() => {});
                    }}
                  >
                    <Zap className="w-3.5 h-3.5" />
                    Force&nbsp;Buy
                  </button>
                  )}
                  <button
                    className={`${styles.waitingBtn} ${styles.cancel}`}
                    type="button"
                    onClick={() => {
                      fetch(`/next-api/trades/${encodeURIComponent(t.symbol)}/cancel`, { method: "POST" }).catch(() => {});
                      onCancelWaiting(t.symbol);
                    }}
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    Cancel
                  </button>
                  <div className={`${styles.tradeMeta} ${styles.waiting}`}>
                    {"Waiting for trade signal....".split("").map((ch, i) => (
                      <span
                        key={i}
                        className={styles.pianoLetter}
                        style={{ animationDelay: `${i * 0.09}s` }}
                      >
                        {ch === " " ? "\u00A0" : ch}
                      </span>
                    ))}
                  </div>
                </div>

                {/* AI Guard — Entry blocked panel */}
                {(() => {
                  const suggestion = aiSuggestions.find(
                    (s) => s.symbol === t.symbol && (s.type === "ENTRY_BLOCKED" || s.type === "REGIME_CAUTION") && !s.dismissed
                  );
                  if (!suggestion) return null;

                  const isBlocked = suggestion.type === "ENTRY_BLOCKED";
                  const ru = suggestion.marketRegime.toUpperCase();
                  let themeColor = "#a855f7";
                  let label = isBlocked ? "AI blocked entry (Sideways)" : "AI suggests CAUTION (Sideways)";
                  if (ru.includes("UP") || ru.includes("BULL")) {
                    themeColor = "#22c55e";
                    label = "AI confirms UPWARDS";
                  } else if (ru.includes("DOWN") || ru.includes("BEAR")) {
                    themeColor = "#ef4444";
                    label = isBlocked ? "AI blocked entry (Downwards)" : "AI suggests CAUTION (Downwards)";
                  } else if (ru === "CHOPPY" || ru === "CHOP") {
                    themeColor = "#ec4899";
                    label = isBlocked ? "AI blocked entry (Choppy)" : "AI suggests CAUTION (Choppy)";
                  } else if (ru === "TRADEABLE") {
                    themeColor = "#06b6d4";
                    label = "AI confirms TRADEABLE";
                  } else if (ru === "UNKNOWN") {
                    themeColor = "#f59e0b";
                    label = isBlocked ? "AI blocked entry (AI Error: treated as Sideways)" : "AI Error (treated as Sideways)";
                  }

                  return (
                    <div style={{
                      display: "flex",
                      flexDirection: "column",
                      borderRadius: "6px",
                      background: `${themeColor}14`,
                      border: `1px solid ${themeColor}40`,
                      marginTop: "15px",
                      marginBottom: "15px",
                      overflow: "hidden",
                      boxShadow: "0 4px 14px rgba(0, 0, 0, 0.18)",
                    }}>
                      <div style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        background: themeColor,
                        color: "#fff",
                        padding: "3px 8px",
                        fontSize: "11px",
                        fontWeight: 700,
                      }}>
                        <span style={{ overflowWrap: "anywhere" }}>{label}</span>
                        <button
                          type="button"
                          onClick={() => {
                            fetch(`/next-api/ai/dismiss`, {
                              method: "POST",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({ symbol: t.symbol }),
                            }).catch(() => {});
                          }}
                          style={{
                            border: "none",
                            background: "transparent",
                            color: "#fff",
                            cursor: "pointer",
                            fontSize: "13px",
                            fontWeight: 700,
                            lineHeight: 1,
                            padding: "0 2px",
                            flexShrink: 0,
                          }}
                          aria-label="Dismiss"
                        >
                          ×
                        </button>
                      </div>
                      <div style={{ display: "flex", alignItems: "flex-start", gap: "8px", padding: "8px 10px" }}>
                        <AlertTriangle className="w-4 h-4" style={{ color: themeColor, flexShrink: 0, marginTop: "1px" }} />
                        <div style={{ flex: 1, minWidth: 0, fontSize: "12px", lineHeight: "16px", overflowWrap: "anywhere", wordBreak: "break-word" }}>
                          <span style={{ color: "var(--theme-text-gray-500)" }}>{suggestion.reason} ({suggestion.confidence}%)</span>
                        </div>
                      </div>
                    </div>
                  );
                })()}

                {forceBuyEnabled && (
                  <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap", marginTop: 10, borderTop: "1px solid var(--theme-border-light)", paddingTop: 10 }}>
                    <AutoTriggerRow symbol={t.symbol} activeLtps={activeLtps} inPosition={false} autoTriggerBuyPrice={t.autoTriggerBuyPrice} autoTriggerBuyMode={t.autoTriggerBuyMode} />
                  </div>
                )}

                {/* Trade Configuration for Waiting Trades */}
                <div className={styles.tradeConfig}>
                  <div className="text-xs" style={{ color: "var(--theme-text-gray-500)", display: "flex", alignItems: "center", justifyContent: "center", flexWrap: "wrap" }}>
                    <span>
                      Trades: {t.numberOfTrades} | SL: {t.stopLossNumberEnabled ? t.stopLossNumber : "OFF"} | Tgt: {t.targetPointsEnabled ? t.targetPoints : "OFF"} | TSL: {t.trailingAfterTargetEnabled ? t.trailingAfterTarget : "OFF"}
                      {t.minToHoldEnabled && ` | Min Tgt: ${t.minToHold}`}
                      {` | LTP: ${getLtp(t.symbol) ?? "—"} | Lot: ${t.lotSize} (${t.lotValue})`}
                    </span>
                    {t.scalpDog && scalpingWatchdogArmed && (
                      <span
                        title="Scalp Dog watching this symbol"
                        style={{ display: "inline-flex", alignItems: "center", marginLeft: 6, color: "#f59e0b" }}
                      >
                        <Dog size={13} strokeWidth={2.2} />
                      </span>
                    )}
                  </div>
                </div>
              </div>
  );


  const renderAiRegimeBadge = (symbol: string, marginLeft = 6) => {
    if (!aiGuardActive || !aiSymbolEnabled[symbol]) return null;
    const r = aiRegime[symbol];
    if (!r) return <span style={{ marginLeft, background: "#6b7280", color: "#fff", fontSize: 10, fontWeight: 600, padding: "1px 6px", borderRadius: 4 }}>ANALYZING</span>;
    const ru = r.regime.toUpperCase();
    if (ru === "UNKNOWN") return <span style={{ marginLeft, background: "#f59e0b", color: "#fff", fontSize: 10, fontWeight: 600, padding: "1px 6px", borderRadius: 4 }}>ERROR</span>;
    let label = "SIDEWAYS", color = "#a855f7";
    if (ru.includes("UP") || ru.includes("BULL")) { label = "UPWARDS"; color = "#22c55e"; }
    else if (ru.includes("DOWN") || ru.includes("BEAR")) { label = "DOWNWARDS"; color = "#ef4444"; }
    else if (ru === "CHOPPY" || ru === "CHOP") { label = "CHOPPY"; color = "#ec4899"; }
    else if (ru === "TRADEABLE") { label = "TRADEABLE"; color = "#06b6d4"; }
    return <span style={{ marginLeft, background: color, color: "#fff", fontSize: 10, fontWeight: 600, padding: "1px 6px", borderRadius: 4 }}>{label}</span>;
  };

  // Signal-source badge — click toggles between the symbol's own candles
  // (REAL) and the Nifty50 index stream (N50). Reverting to REAL with no
  // real history leaves the chart blank and signals WAIT — harmless.
  const renderSignalIcon = (symbol: string) => {
    const bound = niftySignalBindings[symbol];
    return (
      <button
        type="button"
        title={bound
          ? `Running on ${bound} (Nifty50 stream) — click to switch back to real candles`
          : "Signal source: symbol's own candles — click to switch to Nifty50"}
        onClick={() => {
          fetch(`/next-api/trades/${encodeURIComponent(symbol)}/use-nifty`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled: !bound }),
          }).catch(() => {});
        }}
        style={{
          display: "inline-flex", alignItems: "center", justifyContent: "center",
          marginLeft: 4, height: 15, padding: "0 3px", fontSize: 9, fontWeight: 800,
          letterSpacing: 0.4, lineHeight: 1, borderRadius: 3, cursor: "pointer",
          color: bound ? "#0891b2" : "#64748b",
          border: bound ? "1.5px solid #0891b2" : "1.5px solid #94a3b8",
          background: "transparent",
        }}
      >{bound ? "N50" : "REAL"}</button>
    );
  };

  const renderAiToggle = (symbol: string) => {
    if (!aiGuardActive) return null;
    const enabled = !!aiSymbolEnabled[symbol];
    return (
      <button
        type="button"
        onClick={() => {
          fetch(`/next-api/ai/symbol-toggle`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ symbol, enabled: !enabled }),
          }).catch(() => {});
        }}
        className={`${styles.aiToggle} ${enabled ? styles.enabled : ""}`}
        aria-label={enabled ? "AI Guard ON — click to disable" : "AI Guard OFF — click to enable"}
      >
        <span className={styles.aiToggleTrack}>
          <span className={styles.aiToggleThumb} />
        </span>
        AI
      </button>
    );
  };

  const isEmpty =
    safeActiveTrades.length === 0 &&
    safeWaitingTrades.length === 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0, padding: 16, color: "var(--theme-popup-text)" }}>
      {/* Header */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 24, flexShrink: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Activity size={24} style={{ color: "var(--theme-popup-border)" }} />
          <h2 className="text-xl font-bold">Active Trades</h2>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--theme-popup-label)" }}>
          <span>Active: {safeActiveTrades.length} | Waiting: {safeWaitingTrades.length}</span>
          {safeActiveTrades.length > 0 && (
            <span style={{ background: "var(--theme-status-success)", color: "#fff", fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 4 }}>RUNNING</span>
          )}
        </div>
      </div>

      {/* Scrollable trade grid */}
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", scrollbarWidth: "thin" }}>
        {isEmpty && (
          <div className={styles.empty}>No active or waiting trades.</div>
        )}
        <div
          className={styles.activeTrades}
          style={{
            gridTemplateColumns: "1fr",
            gap: 14,
            alignItems: "start",
          }}
        >
          {/* real active trades */}
          {mergedTrades.map((item) =>
            item.kind === "active" ? renderActiveCard(item.trade) : renderWaitingCard(item.trade)
          )}

          {/* Pending symbols — not yet initialized */}
          {mounted && isHydrated && (() => {
            const pending = safeWaitingTrades.filter((t) => !initializedSymbols.has(t.symbol));
            if (pending.length === 0) return null;
            return pending.map((t) => {
              const histStatus = symbolHistoryStatus[t.symbol];
              const historyFailed = histStatus?.status === "failed";
              const showError = historyFailed;

              const errorMessage = "History fetch failed (0 candles). Strategy may not work correctly without history. Remove and re-add, or keep with limited accuracy.";

              return showError ? (
                <div key={`pending-${t.symbol}`} className={styles.pendingBanner} style={{ borderColor: "rgba(245,158,11,0.25)", background: "rgba(245,158,11,0.04)", marginBottom: 0 }}>
                  <div className={styles.loadingBarContainer} style={{ background: "rgba(245,158,11,0.1)", borderColor: "rgba(245,158,11,0.2)" }}>
                    <div className={styles.loadingBar} style={{ width: "100%", background: "#f59e0b", opacity: 0.6 }} />
                    <div className={styles.errorContent} style={{ color: "#fef3c7" }}>
                      <span className={styles.errorIconBox}>
                        <AlertTriangle className="w-4 h-4" />
                      </span>
                      <span className={styles.errorMarquee}>
                        <span className={styles.errorMarqueeInner}>
                          <span>{errorMessage}</span>
                          <span aria-hidden="true">{errorMessage}</span>
                        </span>
                      </span>
                    </div>
                  </div>
                  <div className={styles.bannerBottom}>
                    <span className={styles.bannerSymbol} style={{ color: "#f59e0b" }}>
                      {renderSymbolWithBadge(t.symbol)}
                    </span>
                    <div className={styles.bannerActions}>
                      <button
                        className={`${styles.waitingBtn} ${styles.danger}`}
                        type="button"
                        style={{ padding: "2px 8px", fontSize: "11px" }}
                        onClick={() => {
                          fetch(`/next-api/trades/${encodeURIComponent(t.symbol)}/cancel`, { method: "POST" }).catch(() => {});
                          onCancelWaiting(t.symbol);
                        }}
                      >
                        <XCircle className="w-3 h-3" />
                        <span>Remove</span>
                      </button>
                      {historyFailed && (
                        <button
                          className={`${styles.waitingBtn} ${styles.dark} keep-anyway-btn`}
                          type="button"
                          style={{ padding: "2px 8px", fontSize: "11px" }}
                          onClick={() => {
                            fetch(`/next-api/trades/${encodeURIComponent(t.symbol)}/force-init`, { method: "POST" }).catch(() => {});
                          }}
                        >
                          <span>Keep</span>
                        </button>
                      )}
                      <button
                        className={`${styles.waitingBtn} ${styles.dark}`}
                        type="button"
                        title="Force Init — skip history and mark as ready"
                        style={{ padding: "2px 6px", fontSize: "11px", background: "rgba(99,102,241,0.15)", color: "#6366f1", border: "1px solid rgba(99,102,241,0.3)" }}
                        onClick={() => {
                          fetch(`/next-api/trades/${encodeURIComponent(t.symbol)}/force-init`, { method: "POST" }).catch(() => {});
                        }}
                      >
                        <Play className="w-3 h-3" />
                        <span>Force&nbsp;Init</span>
                      </button>
                      <button
                        className={`${styles.waitingBtn} ${styles.dark}`}
                        type="button"
                        title="Use Nifty — take BUY/SELL signals from the Nifty50 index candle stream (mirrored for PE)"
                        style={{ padding: "2px 6px", fontSize: "11px", background: "rgba(16,185,129,0.15)", color: "#10b981", border: "1px solid rgba(16,185,129,0.3)" }}
                        onClick={() => {
                          fetch(`/next-api/trades/${encodeURIComponent(t.symbol)}/use-nifty`, { method: "POST" }).catch(() => {});
                        }}
                      >
                        <TrendingUp className="w-3 h-3" />
                        <span>Use&nbsp;Nifty</span>
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <div key={`pending-${t.symbol}`} className={styles.pendingBanner} style={{ marginBottom: 0 }}>
                  <div className={styles.loadingBarContainer}>
                    <div className={styles.loadingBar} style={{
                      width: `${(() => {
                        const cycleMs = 5000;
                        const elapsed = nowMs - (addedAtMap[t.symbol] ?? nowMs);
                        const cycleProgress = (elapsed % cycleMs) / cycleMs;
                        return Math.min(cycleProgress * 100, 100);
                      })()}%`,
                      background: "var(--theme-status-waiting)"
                    }} />
                    <span className={styles.loadingText}>
                      {historyFailed ? "RETRYING HISTORY FETCH..." : "INITIALIZING STRATEGY ENGINE..."}
                    </span>
                  </div>
                  <div className={styles.bannerBottom}>
                    <span className={styles.bannerSymbol}>
                      {renderSymbolWithBadge(t.symbol)}
                    </span>
                    <div className={styles.bannerActions}>
                      <button
                        className={`${styles.waitingBtn} ${styles.dark}`}
                        type="button"
                        title="Force Init — skip history and mark as ready"
                        style={{ padding: "2px 6px", fontSize: "11px" }}
                        onClick={() => {
                          fetch(`/next-api/trades/${encodeURIComponent(t.symbol)}/force-init`, { method: "POST" }).catch(() => {});
                        }}
                      >
                        <Play className="w-3 h-3" />
                        <span>Force&nbsp;Init</span>
                      </button>
                      <button
                        className={`${styles.waitingBtn} ${styles.dark}`}
                        type="button"
                        title="Use Nifty — take BUY/SELL signals from the Nifty50 index candle stream (mirrored for PE)"
                        style={{ padding: "2px 6px", fontSize: "11px", background: "rgba(16,185,129,0.15)", color: "#10b981", border: "1px solid rgba(16,185,129,0.3)" }}
                        onClick={() => {
                          fetch(`/next-api/trades/${encodeURIComponent(t.symbol)}/use-nifty`, { method: "POST" }).catch(() => {});
                        }}
                      >
                        <TrendingUp className="w-3 h-3" />
                        <span>Use&nbsp;Nifty</span>
                      </button>
                      <button
                        className={`${styles.waitingBtn} ${styles.danger}`}
                        type="button"
                        style={{ padding: "2px 8px", fontSize: "11px" }}
                        onClick={() => {
                          fetch(`/next-api/trades/${encodeURIComponent(t.symbol)}/cancel`, { method: "POST" }).catch(() => {});
                          onCancelWaiting(t.symbol);
                        }}
                      >
                        <XCircle className="w-3 h-3" />
                        <span>Cancel</span>
                      </button>
                    </div>
                  </div>
                </div>
              );
            });
          })()}

          {/* Ready waiting trades */}
        </div>
      </div>
    </div>
  );
}
