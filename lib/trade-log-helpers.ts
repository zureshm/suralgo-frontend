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
    /WATCHDOG (?:SL |AI-buffer )?exit triggered for ₹/i.test(line) ||
    /AUTO EXECUTE EXIT triggered for ₹/i.test(line)
  );
}
