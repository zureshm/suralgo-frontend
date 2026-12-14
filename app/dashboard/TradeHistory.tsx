"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useTradeStore } from "../store/TradeStore";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Button } from "@/components/ui/button";
import { Pagination } from "@/components/ui/pagination";
import { History, Trash2, XCircle, Loader2 } from "lucide-react";
import styles from "./TradeHistory.module.scss";
import { isBuyLog, isSellLog, collapseLogs } from "@/lib/trade-log-helpers";

export default function TradeHistory() {
  const router = useRouter();
  const [mounted, setMounted] = useState(false);
  const { tradeHistory, clearTradeHistory, removeTradeHistoryEntry } = useTradeStore();
  const [currentPage, setCurrentPage] = useState(1);
  const [deletingIds, setDeletingIds] = useState<Set<string>>(new Set());
  
  const tradesPerPage = 10;

  useEffect(() => {
    setMounted(true);
  }, []);

  const safeHistory = mounted ? tradeHistory : [];
  
  // Pagination calculations
  const totalPages = Math.ceil(safeHistory.length / tradesPerPage);
  const startIndex = (currentPage - 1) * tradesPerPage;
  const endIndex = startIndex + tradesPerPage;
  const currentTrades = safeHistory.slice(startIndex, endIndex);

  const handlePageChange = (page: number) => {
    setCurrentPage(page);
  };

  return (
    <Card className="w-full">
      <CardHeader>
        <div className="flex items-center justify-between">
          <CardTitle className="flex items-center gap-2 text-lg font-semibold">
            <History className="w-5 h-5" />
            TRADE HISTORY
          </CardTitle>
          {safeHistory.length > 0 && (
            <button
              type="button"
              aria-label="Clear trade history"
              className="transition-colors"
              style={{ color: "var(--theme-tailwind-red-500)" }}
              onClick={() => {
                if (window.confirm("Clear all trade history?")) {
                  fetch("/next-api/trades/history/clear", { method: "POST" }).catch(() => {});
                  clearTradeHistory();
                }
              }}
            >
              <Trash2 className="w-5 h-5" />
            </button>
          )}
        </div>
      </CardHeader>
      
      <CardContent className="space-y-3">
        <div className="flex items-center gap-2">
          <span className="text-sm text-muted-foreground">
            Total Trades: {safeHistory.length}
          </span>
          {safeHistory.length > 0 && (
            <Badge variant="secondary" className="font-semibold">
              {safeHistory.filter(item => item.pnl > 0).length} Wins / {safeHistory.filter(item => item.pnl < 0).length} Losses
            </Badge>
          )}
          {totalPages > 1 && (
            <span className="text-sm text-muted-foreground ml-auto">
              Page {currentPage} of {totalPages}
            </span>
          )}
        </div>
        <Separator />
        <div className="max-h-[380px] overflow-y-auto">
          {safeHistory.length === 0 ? (
            <div className={styles.empty}>No trade history yet</div>
          ) : (
          currentTrades.map((item, index) => {
            const pnlText = item.pnl >= 0 ? `+${item.pnl.toFixed(2)}` : item.pnl.toFixed(2);
            const completedCycles = item.logs.reduce((count, log) => {
              const normalized = log.trim().toUpperCase();
              // Count actual BUY triggers (including RE-ENTRY) as trade cycles
              if (normalized.startsWith("BUY TRIGGERED") || normalized.startsWith("RE-ENTRY TRIGGERED")) {
                return count + 1;
              }
              // Count manual sell (was in position) as cycle completion.
              if (normalized.startsWith("SELL MANUALLY")) {
                return count + 1;
              }
              return count;
            }, 0);
            const tradesDisplay = item.config
              ? `Trades: ${completedCycles} of ${item.config.numberOfTrades}`
              : `Trades: ${completedCycles}`;
            
            return (
              <div key={`${item.id}-${index}`} className={styles.historyItem}>
                <div className={styles.historyItemTop}>
                  <div className={styles.historySymbol}>{item.symbol}</div>
                  <div className="flex items-center gap-3">
                    <div
                      className={`${styles.historyPnl} ${
                        item.pnl >= 0 ? styles.historyPositive : styles.historyNegative
                      }`}
                    >
                      {pnlText}
                    </div>
                    <button
                      type="button"
                      aria-label="Delete this trade history entry"
                      className="transition-colors"
                      style={{ color: "var(--theme-text-gray-400)" }}
                      disabled={deletingIds.has(item.id)}
                      onClick={() => {
                        setDeletingIds((prev) => new Set(prev).add(item.id));
                        fetch(`/next-api/trades/history/${encodeURIComponent(item.id)}/remove`, { method: "POST" })
                          .then(() => {
                            removeTradeHistoryEntry(item.id);
                          })
                          .catch(() => {})
                          .finally(() => {
                            setDeletingIds((prev) => { const next = new Set(prev); next.delete(item.id); return next; });
                          });
                      }}
                    >
                      {deletingIds.has(item.id) ? <Loader2 className="w-4 h-4 animate-spin" /> : <XCircle className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                {item.config && (
                  <div style={{ fontSize: "10px", color: "var(--theme-text-config)", lineHeight: 1.4, padding: "2px 0" }}>
                    {tradesDisplay}
                    {item.config.stopLossNumberEnabled && item.config.stopLossNumber != null ? ` | SL: ${item.config.stopLossNumber}` : ""}
                    {item.config.targetPointsEnabled && item.config.targetPoints != null ? ` | Tgt: ${item.config.targetPoints}` : ""}
                    {item.config.trailingAfterTargetEnabled && item.config.trailingAfterTarget != null ? ` | TSL: ${item.config.trailingAfterTarget}` : ""}
                    {item.config.minToHoldEnabled && item.config.minToHold != null ? ` | Min Tgt: ${item.config.minToHold}` : ""}
                  </div>
                )}

                <details>
                  <summary className={styles.historyDetails}>Details......</summary>
                  <div className={styles.historyLogs}>
                    {item.logs.length === 0 ? (
                      <div className={styles.logLine}>No logs</div>
                    ) : (
                      collapseLogs(item.logs).map(({ text: line, count }, i) => {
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
                                  (match: string, label: string, plValue: string) => {
                                    const isProfit = !plValue.startsWith("-");
                                    const className = isProfit ? styles.plProfit : styles.plLoss;
                                    return `<span class="${className}">${label}: ${plValue}</span>`;
                                  }
                                ) + (count > 1 ? ` <span class="${styles.logCount}">×${count}</span>` : ""),
                            }}
                          />
                        );
                      })
                    )}
                  </div>
                </details>
              </div>
            );
          })
        )}
        </div>
        
        {totalPages > 1 && (
          <Pagination
            currentPage={currentPage}
            totalPages={totalPages}
            onPageChange={handlePageChange}
          />
        )}
      </CardContent>
    </Card>
  );
}
