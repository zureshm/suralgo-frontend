export function isBuyLog(line: string): boolean {
  if (/skipped|blocked|waiting|deferred/i.test(line)) return false;
  return (
    /WATCHDOG (?:TREND )?SCALPING BUY/i.test(line) ||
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
const NUMBER_AGNOSTIC_RE = /setup cancelled/i;

function collapseKey(line: string): string {
  return NUMBER_AGNOSTIC_RE.test(line) ? line.replace(/[\d.,]+/g, "") : line;
}

// Chrome-console style collapsing — consecutive identical lines fold into one
// row with a repeat count. Raw logs are untouched so trade-leg parsing still
// sees the full list.
export function collapseLogs(logs: string[]): CollapsedLog[] {
  const out: Array<CollapsedLog & { key: string }> = [];
  for (const line of logs) {
    const key = collapseKey(line);
    const last = out[out.length - 1];
    if (last && last.key === key) {
      last.text = line; // show the freshest value, count the run
      last.count += 1;
    } else {
      out.push({ text: line, key, count: 1 });
    }
  }
  return out;
}
