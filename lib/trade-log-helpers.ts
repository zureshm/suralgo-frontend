export function isBuyLog(line: string): boolean {
  if (/skipped|blocked|waiting|deferred/i.test(line)) return false;
  return (
    /WATCHDOG (?:(?:REVERSAL|TREND|JUMPING|SUMESH|SURESH|LABHESH|BURST) )?SCALPING BUY/i.test(line) ||
    /(?:FORCE BUY|BOOMBUY|RE-?ENTRY|REENTER|AUTO TRIGGER BUY|BUY)[^₹\n]*(?:triggered for|fired from buffer|at) ₹/i.test(line)
  );
}

export function isSellLog(line: string): boolean {
  if (/skipped|blocked|waiting|deferred|^Cycle \d+/i.test(line)) return false;
  return (
    /SELL triggered for ₹/i.test(line) ||
    /MANUAL END CYCLE/i.test(line) ||
    /SELL manually/i.test(line) ||
    /AUTO SELL triggered/i.test(line) ||
    /SELL \(in loss/i.test(line) ||
    /(?:STOPLOSS|TARGET) hit for ₹/i.test(line) ||
    /SCALP SL hit for ₹/i.test(line) ||
    /WATCHDOG (?:SL |AI-buffer )?exit triggered for ₹/i.test(line) ||
    /AUTO EXECUTE EXIT triggered for ₹/i.test(line)
  );
}

export interface CollapsedLog {
  text: string;
  count: number;
}

// Lines matching this collapse even when their numbers differ — the number
// carries no analytic value (e.g. the EMA30 level in a cancel spam run).
const NUMBER_AGNOSTIC_RE = /setup cancelled|SCALP (?:armed|watching)|hold until|holds until|liquidity swing|fell back|within .*pts of/i;

function collapseKey(line: string): string {
  return NUMBER_AGNOSTIC_RE.test(line) ? line.replace(/[\d.,]+/g, "") : line;
}

// Chrome-console style collapsing — repeated lines fold into one row with a
// repeat count. Matches within a short lookback, not just consecutive lines:
// scalp strategies alternate spam every tick, so strictly-consecutive folding
// would never merge their interleaved duplicates. The merged row moves to the
// freshest position so the tail stays live. Raw logs are untouched so
// trade-leg parsing still sees the full list.
const MERGE_LOOKBACK = 8;

export function collapseLogs(logs: string[]): CollapsedLog[] {
  const out: Array<CollapsedLog & { key: string }> = [];
  for (const line of logs) {
    const key = collapseKey(line);
    const isNumberAgnostic = NUMBER_AGNOSTIC_RE.test(line);
    let idx = -1;
    if (isNumberAgnostic) {
      // For number-agnostic lines (holds, liquidity), merge only consecutive
      // duplicates — different patterns break the group.
      if (out.length > 0 && out[out.length - 1].key === key) {
        idx = out.length - 1;
      }
    } else {
      // Normal lines: search within lookback window.
      for (let i = out.length - 1; i >= Math.max(0, out.length - MERGE_LOOKBACK); i--) {
        if (out[i].key === key) {
          idx = i;
          break;
        }
      }
    }
    if (idx === -1) {
      out.push({ text: line, key, count: 1 });
    } else {
      const [grp] = out.splice(idx, 1);
      grp.text = line; // show the freshest value, count the run
      grp.count += 1;
      out.push(grp);
    }
  }
  return out;
}
